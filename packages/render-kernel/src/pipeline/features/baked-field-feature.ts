// Baked Irradiance Volume GI KernelRenderFeature (`@forgeax/engine-render-kernel`).
// Gathers diffuse indirect irradiance D = E / pi from a cooked Catalog IrradianceVolume
// through the shared octahedral + Chebyshev moment probe field sampler, with optional
// half-resolution joint depth+normal bilateral upsampling and exact diffuse Sky SH
// replacement composited additively onto the HDR scene target.
// - Upfront `supportsCompute` gate: skips compute/storage allocations and dispatches cleanly
//   on WebGL2 (`supportsCompute: false`).
// - Supports full `rg32uint` deferred GBuffer, Wave A compact `r32uint` GBuffer (`gbuffer-a/b/c`),
//   and float forward GBuffer normal/roughness decoding.
// - Runs BEFORE `kernel.subsurface-scatter` and `kernel.tsr-opaque` in `after-opaque`.

import { STANDARD_GBUFFER_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP } from '../shared-shaders.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export type BakedFieldResolution = 'full' | 'half';
export type BakedFieldGBufferMode = 'float' | 'packed-full' | 'packed-compact';

export interface BakedFieldVolumeUpload {
  readonly guid: string;
  readonly digest: string;
  readonly origin: readonly [number, number, number];
  readonly spacing: number;
  readonly dimensions: readonly [number, number, number];
  readonly probeCount: number;
  readonly irradianceBlocks: Float32Array;
  readonly moments: Float32Array;
  readonly meta: Uint32Array;
}

export interface BakedFieldKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Whether backend supports GPU compute + storage buffers (default `true`; false on WebGL2). */
  readonly supportsCompute?: boolean | undefined;
  /** Explicit override for Wave A compact `r32uint` GBuffer decoding (auto-detected from texture format). */
  readonly compactGBuffer?: boolean | undefined;
}

export interface BakedFieldKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly supportsCompute: boolean;
  isSupported(): boolean;
  setVolume(
    volume: BakedFieldVolumeUpload | undefined,
  ): Result<{ readonly bytes: number }, KernelError>;
  setResolution(resolution: BakedFieldResolution): void;
  setEnabled(enabled: boolean): void;
  resetExecutedPasses(): void;
  getLastExecutedPasses(): readonly string[];
  dispose(): void;
}

const BUFFER_USAGE_STORAGE_COPY_DST = 0x80 | 0x08;
const BUFFER_USAGE_UNIFORM_COPY_DST = 0x40 | 0x08;
const IRRADIANCE_FIELD_UNIFORM_BYTES = 256;
const IRRADIANCE_FIELD_RELOCATION_LIMIT = 0.45;
const BAKED_VIEW_UNIFORM_FLOATS = 80; // 320 bytes (16B aligned)

export function packBakedFieldUniform(
  volume: Pick<BakedFieldVolumeUpload, 'origin' | 'spacing' | 'dimensions' | 'probeCount'>,
): Uint8Array {
  const bytes = new Uint8Array(IRRADIANCE_FIELD_UNIFORM_BYTES);
  const f = new Float32Array(bytes.buffer);
  const u = new Uint32Array(bytes.buffer);
  const i = new Int32Array(bytes.buffer);
  const [dx, dy, dz] = volume.dimensions;
  f[0] = volume.origin[0];
  f[1] = volume.origin[1];
  f[2] = volume.origin[2];
  f[3] = volume.spacing;
  u[4] = dx;
  u[5] = dy;
  u[6] = dz;
  u[7] = volume.probeCount;
  const depthClamp =
    Math.ceil(Math.sqrt(3) * (1 + IRRADIANCE_FIELD_RELOCATION_LIMIT)) * volume.spacing;
  f[8] = 0.25 * volume.spacing;
  f[9] = 0.1 * volume.spacing;
  f[10] = depthClamp;
  f[11] = 0;
  u[12] = 1;
  u[13] = dx * dy * dz;
  u[14] = 0;
  u[15] = 0;
  // Level 0 toroidal window [0,0,0], validMin [0,0,0], validMax [dx,dy,dz].
  i[16] = 0;
  i[17] = 0;
  i[18] = 0;
  i[19] = 0;
  i[32] = 0;
  i[33] = 0;
  i[34] = 0;
  i[35] = 0;
  i[48] = dx;
  i[49] = dy;
  i[50] = dz;
  i[51] = 0;
  return bytes;
}

const KERNEL_WGSL_STANDARD_GBUFFER = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

const WGSL_BAKED_VIEW_STRUCT = /* wgsl */ `
struct BakedViewUniform {
  inv_view_proj: mat4x4<f32>,
  inv_view: mat4x4<f32>,
  cam_pos_normal_mode: vec4<f32>,
  gather_dims: vec4<u32>,
  sky_color_intensity: vec4<f32>,
  ground_color_env: vec4<f32>,
  hemi_dir_pad: vec4<f32>,
  env_sky_sh: array<vec4<f32>, 7>,
};

fn decodeKernelGBufferNormal(raw: vec3<f32>, normal_mode: u32, inv_view: mat4x4<f32>) -> vec3<f32> {
  if (normal_mode == 2u) {
    let len2 = dot(raw, raw);
    return select(vec3<f32>(0.0, 1.0, 0.0), raw * inverseSqrt(len2), len2 > 1e-10);
  }
  let vn = select(raw, raw * 2.0 - vec3<f32>(1.0), normal_mode == 1u);
  let wn = (inv_view * vec4<f32>(vn, 0.0)).xyz;
  let len2 = dot(wn, wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(len2), len2 > 1e-10);
}

fn receiverWorldPosition(pixel: vec2<u32>, depth: f32, extent: vec2<u32>, inv_vp: mat4x4<f32>) -> vec3<f32> {
  let uv = (vec2<f32>(pixel) + vec2<f32>(0.5)) / vec2<f32>(extent);
  let p = inv_vp * vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
  return p.xyz / p.w;
}
`;

const WGSL_BAKED_FIELD_SAMPLER = /* wgsl */ `
struct IrradianceField {
  originSpacing: vec4<f32>,
  dimensionsCount: vec4<u32>,
  bias: vec4<f32>,
  levels: vec4<u32>,
  window: array<vec4<i32>, 4>,
  validMin: array<vec4<i32>, 4>,
  validMax: array<vec4<i32>, 4>,
};

const IRRADIANCE_FIELD_PROBE_STRIDE = 144u;
const IRRADIANCE_FIELD_PROBE_ACTIVE = 1u;
const IRRADIANCE_FIELD_PROBE_INSIDE = 2u;
const IRRADIANCE_FIELD_PROBE_RELOCATED = 3u;
const IRRADIANCE_FIELD_CORNERS = 16u;

@group(0) @binding(0) var<uniform> u_baked: BakedViewUniform;
@group(0) @binding(1) var<uniform> irradianceField: IrradianceField;
@group(0) @binding(2) var<storage, read> irradianceFieldProbes: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> irradianceFieldMoments: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read> irradianceFieldMeta: array<vec4<u32>>;
@group(0) @binding(5) var gbufferDepth: texture_depth_2d;

fn fieldLinearId(gid: vec3<u32>, groups: vec3<u32>) -> u32 {
  return gid.x + gid.y * groups.x * 64u;
}

fn irradianceFieldLevelScale(level: u32) -> f32 {
  return f32(1u << level);
}

fn irradianceFieldProbeIndex(level: u32, cell: vec3<i32>) -> u32 {
  let d = vec3<i32>(irradianceField.dimensionsCount.xyz);
  let c = vec3<u32>(((cell % d) + d) % d);
  let dims = irradianceField.dimensionsCount.xyz;
  return level * irradianceField.levels.y + (c.z * dims.y + c.y) * dims.x + c.x;
}

fn irradianceFieldOctEncode(direction: vec3<f32>) -> vec2<f32> {
  let n = direction / (abs(direction.x) + abs(direction.y) + abs(direction.z));
  if (n.z >= 0.0) { return n.xy; }
  return (vec2<f32>(1.0) - abs(n.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), n.xy >= vec2<f32>(0.0));
}

struct IrradianceFieldTaps {
  index: vec4<u32>,
  weight: vec4<f32>,
};

fn irradianceFieldOctWrap(coordinate: vec2<i32>, size: i32) -> vec2<u32> {
  var c = coordinate;
  if (c.x < 0) { c = vec2<i32>(-c.x - 1, size - 1 - c.y); }
  else if (c.x >= size) { c = vec2<i32>(2 * size - c.x - 1, size - 1 - c.y); }
  if (c.y < 0) { c = vec2<i32>(size - 1 - c.x, -c.y - 1); }
  else if (c.y >= size) { c = vec2<i32>(size - 1 - c.x, 2 * size - c.y - 1); }
  return vec2<u32>(c);
}

fn irradianceFieldOctTaps(direction: vec3<f32>, size: u32) -> IrradianceFieldTaps {
  let xy = (irradianceFieldOctEncode(direction) * 0.5 + vec2<f32>(0.5)) * f32(size) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(xy));
  let f = xy - vec2<f32>(base);
  var taps: IrradianceFieldTaps;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2<i32>(i32(tap & 1u), i32(tap >> 1u));
    let axis = select(vec2<f32>(1.0) - f, f, offset > vec2<i32>(0));
    let c = irradianceFieldOctWrap(base + offset, i32(size));
    taps.index[tap] = c.y * size + c.x;
    taps.weight[tap] = axis.x * axis.y;
  }
  return taps;
}

fn irradianceFieldDiffuseOct(probe: u32, direction: vec3<f32>) -> vec4<f32> {
  let taps = irradianceFieldOctTaps(direction, 8u);
  let base = probe * IRRADIANCE_FIELD_PROBE_STRIDE;
  var value = vec3<f32>(0.0);
  var weight = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let stored = irradianceFieldProbes[base + taps.index[tap]];
    if (!(taps.weight[tap] > 0.0) || !(stored.w > 0.0)) { continue; }
    value += stored.xyz * taps.weight[tap];
    weight += taps.weight[tap];
  }
  if (!(weight > 0.0)) { return vec4<f32>(0.0); }
  return vec4<f32>(value / weight, 1.0);
}

fn irradianceFieldDepth(probe: u32, direction: vec3<f32>) -> vec2<f32> {
  let taps = irradianceFieldOctTaps(direction, 8u);
  var moments = vec2<f32>(0.0);
  for (var tap = 0u; tap < 4u; tap++) {
    moments += irradianceFieldMoments[probe * 64u + taps.index[tap]] * taps.weight[tap];
  }
  return moments;
}

fn irradianceFieldProbeOffset(state: vec4<u32>, spacing: f32) -> vec3<f32> {
  return vec3<f32>(unpack2x16float(state.z), unpack2x16float(state.w).x) * spacing;
}

struct IrradianceFieldCorners {
  values: array<vec3<f32>, 16>,
  weights: array<f32, 16>,
  valid: bool,
};

struct IrradianceFieldSupport {
  unavailable: bool,
  pendingRelocation: bool,
};

fn irradianceFieldLevelCorners(
  corners: ptr<function, IrradianceFieldCorners>,
  first: u32,
  level: u32,
  position: vec3<f32>,
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  normalClearance: bool,
  support: ptr<function, IrradianceFieldSupport>,
) -> f32 {
  let scale = irradianceFieldLevelScale(level);
  let spacing = irradianceField.originSpacing.w * scale;
  let lo = irradianceField.validMin[level].xyz;
  let hi = irradianceField.validMax[level].xyz - vec3<i32>(1);
  if (any(hi < lo)) { return 0.0; }
  let biased = position + (normal * irradianceField.bias.x + viewDir * irradianceField.bias.y) * scale;
  let lightingPosition = position + normal * irradianceField.bias.x * scale * select(0.0, 1.0, normalClearance);
  let q = clamp((lightingPosition - irradianceField.originSpacing.xyz) / spacing, vec3<f32>(lo), vec3<f32>(hi));
  let base = vec3<i32>(min(floor(q), vec3<f32>(max(hi - vec3<i32>(1), lo))));
  let f = q - vec3<f32>(base);
  var total = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3<u32>(corner & 1u, (corner >> 1u) & 1u, corner >> 2u);
    let cell = base + vec3<i32>(offset);
    if (any(cell > hi)) { continue; }
    let probe = irradianceFieldProbeIndex(level, cell);
    let state = irradianceFieldMeta[probe];
    let probePosition = irradianceField.originSpacing.xyz + vec3<f32>(cell) * spacing
      + irradianceFieldProbeOffset(state, spacing);
    let toProbe = probePosition - position;
    if (dot(toProbe, normal) <= 0.0) { continue; }
    let axis = select(vec3<f32>(1.0) - f, f, offset > vec3<u32>(0u));
    let trilinear = axis.x * axis.y * axis.z;
    if (!(trilinear > 0.0)) { continue; }
    if (state.y != IRRADIANCE_FIELD_PROBE_ACTIVE) {
      if (state.y == IRRADIANCE_FIELD_PROBE_RELOCATED && state.x == 0u) {
        (*support).pendingRelocation = true;
      } else if (state.y != IRRADIANCE_FIELD_PROBE_INSIDE) {
        (*support).unavailable = true;
      }
      continue;
    }
    let value = irradianceFieldDiffuseOct(probe, normal);
    if (!(value.w > 0.0)) { (*support).unavailable = true; continue; }
    let fromProbe = biased - probePosition;
    let dist = length(fromProbe);
    let momentDirection = select(normal, fromProbe / dist, dist > 1e-6);
    let moments = irradianceFieldDepth(probe, momentDirection);
    let mean = moments.x;
    let variance = abs(mean * mean - moments.y);
    var visibility = 1.0;
    if (dist > mean) {
      let delta = dist - mean;
      let chebyshev = variance / (variance + delta * delta);
      visibility = chebyshev * chebyshev * chebyshev;
    }
    let weight = trilinear * visibility;
    if (!(weight > 0.0)) { continue; }
    (*corners).values[first + corner] = value.xyz;
    (*corners).weights[first + corner] = weight;
    total += weight;
  }
  return total;
}

fn irradianceFieldSupportedCorners(
  corners: ptr<function, IrradianceFieldCorners>,
  first: u32,
  level: u32,
  position: vec3<f32>,
  normal: vec3<f32>,
  viewDir: vec3<f32>,
) -> f32 {
  var support: IrradianceFieldSupport;
  var normalClearance = false;
  for (var stage = 0u; stage < 2u; stage++) {
    let total = irradianceFieldLevelCorners(corners, first, level, position, normal, viewDir, normalClearance, &support);
    if (stage != 0u) { return total; }
    if (total > 0.0 || support.unavailable) { return total; }
    if (support.pendingRelocation) { return 0.0; }
    normalClearance = true;
  }
  return 0.0;
}

fn sampleIrradianceField(position: vec3<f32>, normal: vec3<f32>, viewDir: vec3<f32>) -> vec4<f32> {
  if (irradianceField.levels.z != 0u) { return vec4<f32>(0.0); }
  var corners: IrradianceFieldCorners;
  for (var c = 0u; c < IRRADIANCE_FIELD_CORNERS; c++) {
    corners.values[c] = vec3<f32>(0.0);
    corners.weights[c] = 0.0;
  }
  let count = max(irradianceField.levels.x, 1u);
  var level = count - 1u;
  var alpha = 1.0;
  for (var l = 0u; l + 1u < count; l++) {
    let q = (position - irradianceField.originSpacing.xyz) / (irradianceField.originSpacing.w * irradianceFieldLevelScale(l));
    let lo = vec3<f32>(irradianceField.validMin[l].xyz);
    let hi = vec3<f32>(irradianceField.validMax[l].xyz - vec3<i32>(1));
    let edge = min(q - lo, hi - q);
    let t = min(edge.x, min(edge.y, edge.z));
    if (!(t > 0.0)) { continue; }
    level = l;
    alpha = select(1.0, clamp(t / irradianceField.bias.w, 0.0, 1.0), irradianceField.bias.w > 0.0);
    break;
  }
  let fine = irradianceFieldSupportedCorners(&corners, 0u, level, position, normal, viewDir);
  var coarse = 0.0;
  if (level + 1u < count && (alpha < 1.0 || !(fine > 0.0))) {
    coarse = irradianceFieldSupportedCorners(&corners, 8u, level + 1u, position, normal, viewDir);
  }
  let wFine = select(0.0, alpha, fine > 0.0);
  let wCoarse = select(0.0, select(1.0 - alpha, 1.0, !(fine > 0.0)), coarse > 0.0);
  let total = wFine + wCoarse;
  if (!(total > 0.0)) { return vec4<f32>(0.0); }
  let sFine = select(0.0, wFine / (fine * total), fine > 0.0);
  let sCoarse = select(0.0, wCoarse / (coarse * total), coarse > 0.0);
  var sum = vec3<f32>(0.0);
  var weightSum = 0.0;
  for (var c = 0u; c < 8u; c++) {
    let w = corners.weights[c] * sFine;
    if (w > 0.0) { sum += corners.values[c] * w; weightSum += w; }
  }
  for (var c = 8u; c < 16u; c++) {
    let w = corners.weights[c] * sCoarse;
    if (w > 0.0) { sum += corners.values[c] * w; weightSum += w; }
  }
  if (!(weightSum > 0.0)) { return vec4<f32>(0.0); }
  return vec4<f32>(max(sum / weightSum, vec3<f32>(0.0)), 1.0);
}
`;

function buildNormalDecl(mode: BakedFieldGBufferMode): string {
  return mode === 'float'
    ? '@group(0) @binding(6) var gbufferNormal: texture_2d<f32>;'
    : `${KERNEL_WGSL_STANDARD_GBUFFER}\n@group(0) @binding(6) var gbufferNormalPacked: texture_2d<u32>;`;
}

function buildNormalDecodeSnippet(
  mode: BakedFieldGBufferMode,
  pixelVar: string,
  depthVar: string,
  posVar: string,
  normalVar: string,
  abortStmt: string,
): string {
  if (mode === 'packed-compact') {
    return `  let gbA_${pixelVar} = textureLoad(gbufferNormalPacked, vec2<i32>(${pixelVar}), 0).r;
  if (!(${depthVar} > 0.0 && ${depthVar} <= 1.0) || gbA_${pixelVar} == 0u) { ${abortStmt}; }
  let ${posVar} = receiverWorldPosition(${pixelVar}, ${depthVar}, extent, u_baked.inv_view_proj);
  let ${normalVar} = decodeStandardGBufferNormal(vec2<u32>(gbA_${pixelVar}, 0u)).xyz;`;
  }
  if (mode === 'packed-full') {
    return `  let packedN_${pixelVar} = textureLoad(gbufferNormalPacked, vec2<i32>(${pixelVar}), 0).rg;
  if (!(${depthVar} > 0.0 && ${depthVar} <= 1.0) || !standardGBufferValid(packedN_${pixelVar})) { ${abortStmt}; }
  let ${posVar} = receiverWorldPosition(${pixelVar}, ${depthVar}, extent, u_baked.inv_view_proj);
  let ${normalVar} = decodeStandardGBufferNormal(packedN_${pixelVar}).xyz;`;
  }
  return `  let rawN_${pixelVar} = textureLoad(gbufferNormal, vec2<i32>(${pixelVar}), 0);
  if (!(${depthVar} > 0.0 && ${depthVar} <= 1.0) || rawN_${pixelVar}.w < 0.5) { ${abortStmt}; }
  let ${posVar} = receiverWorldPosition(${pixelVar}, ${depthVar}, extent, u_baked.inv_view_proj);
  let normalMode_${pixelVar} = u32(max(u_baked.cam_pos_normal_mode.w, 0.0) + 0.5);
  let ${normalVar} = decodeKernelGBufferNormal(rawN_${pixelVar}.xyz, normalMode_${pixelVar}, u_baked.inv_view);`;
}

export function buildBakedFieldGatherWgsl(mode: BakedFieldGBufferMode): string {
  const normalDecl = buildNormalDecl(mode);
  const decodeNormal = buildNormalDecodeSnippet(
    mode,
    'pixel',
    'depth',
    'position',
    'normal',
    'return',
  );
  return /* wgsl */ `
${WGSL_BAKED_VIEW_STRUCT}
${WGSL_BAKED_FIELD_SAMPLER}
${normalDecl}
@group(0) @binding(7) var<storage, read_write> gathered: array<vec4<f32>>;

@compute @workgroup_size(64)
fn gatherBakedField(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = fieldLinearId(gid, groups);
  let size = u_baked.gather_dims.xy;
  if (i >= size.x * size.y) { return; }
  let extent = u_baked.gather_dims.zw;
  let scale = select(1u, 2u, any(size != extent));
  let pixel = min(vec2<u32>(i % size.x, i / size.x) * scale, extent - vec2<u32>(1u));
  gathered[i] = vec4<f32>(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let depth = textureLoad(gbufferDepth, vec2<i32>(pixel), 0);
${decodeNormal}
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let value = sampleIrradianceField(position, normal, toView / max(length(toView), 1e-8));
  gathered[i] = select(vec4<f32>(0.0), vec4<f32>(value.xyz, 1.0), value.w > 0.0);
}
`;
}

export function buildBakedFieldUpsampleWgsl(mode: BakedFieldGBufferMode): string {
  const normalDecl = buildNormalDecl(mode);
  const decodePixelNormal = buildNormalDecodeSnippet(
    mode,
    'pixel',
    'depth',
    'position',
    'normal',
    'return',
  );
  const decodeSourceNormal = buildNormalDecodeSnippet(
    mode,
    'source',
    'sourceDepth',
    'sourcePosition',
    'sourceNormal',
    'continue',
  );
  return /* wgsl */ `
${WGSL_BAKED_VIEW_STRUCT}
${WGSL_BAKED_FIELD_SAMPLER}
${normalDecl}
@group(0) @binding(7) var<storage, read> gatheredIn: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> upsampled: array<vec4<f32>>;

@compute @workgroup_size(64)
fn upsampleBakedField(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {
  let i = fieldLinearId(gid, groups);
  let extent = u_baked.gather_dims.zw;
  if (i >= extent.x * extent.y) { return; }
  upsampled[i] = vec4<f32>(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let pixel = vec2<u32>(i % extent.x, i / extent.x);
  let depth = textureLoad(gbufferDepth, vec2<i32>(pixel), 0);
${decodePixelNormal}
  let size = u_baked.gather_dims.xy;
  let spacing = irradianceField.originSpacing.w;
  let xy = clamp(vec2<f32>(pixel) * 0.5, vec2<f32>(0.0), vec2<f32>(size - vec2<u32>(1u)));
  let base = vec2<u32>(min(floor(xy), vec2<f32>(max(size, vec2<u32>(2u)) - vec2<u32>(2u))));
  let f = xy - vec2<f32>(base);
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2<u32>(tap & 1u, tap >> 1u);
    let g = min(base + offset, size - vec2<u32>(1u));
    let value = gatheredIn[g.y * size.x + g.x];
    if (value.w == 0.0) { continue; }
    let source = min(g * 2u, extent - vec2<u32>(1u));
    let sourceDepth = textureLoad(gbufferDepth, vec2<i32>(source), 0);
${decodeSourceNormal}
    let axis = select(vec2<f32>(1.0) - f, f, offset > vec2<u32>(0u));
    let plane = abs(dot(sourcePosition - position, normal)) / (0.25 * spacing);
    let weight = axis.x * axis.y * exp(-plane * plane) * pow(max(dot(sourceNormal, normal), 0.0), 8.0);
    if (!(weight > 0.0)) { continue; }
    sum += value.xyz * weight;
    total += weight;
  }
  if (total > 0.0) {
    upsampled[i] = vec4<f32>(sum / total, 1.0);
  } else {
    let toView = u_baked.cam_pos_normal_mode.xyz - position;
    let fallback = sampleIrradianceField(position, normal, toView / max(length(toView), 1e-8));
    upsampled[i] = select(vec4<f32>(0.0), vec4<f32>(fallback.xyz, 1.0), fallback.w > 0.0);
  }
}
`;
}

function buildCompositeDecodeSurface(mode: BakedFieldGBufferMode): string {
  if (mode === 'packed-compact') {
    return `  let gbA = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).r;
  let gbB = textureLoad(gbufferSpecularPacked, vec2<i32>(pixel), 0).r;
  if (!(depth > 0.0 && depth <= 1.0) || gbA == 0u || !compactGBufferLit(gbB)) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let n = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  let b = unpack4x8unorm(gbB);
  let c = unpack4x8unorm(textureLoad(gbufferAlbedoPacked, vec2<i32>(pixel), 0).r);
  let base = decodeCompactBaseColor(c.rgb);
  let metallic = clamp(b.r, 0.0, 1.0);
  let roughness = clamp(b.b, 0.04, 1.0);
  let ao = clamp(c.a, 0.0, 1.0);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);
  let f0_dielectric = vec3<f32>(b.g * 0.08);
  let dielectric_f90 = clamp(f0_dielectric.g * 50.0, 0.0, 1.0);`;
  }
  if (mode === 'packed-full') {
    return `  let packedN = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).rg;
  if (!(depth > 0.0 && depth <= 1.0) || !standardGBufferValid(packedN)) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let nr = decodeStandardGBufferNormal(packedN);
  let n = nr.xyz;
  let roughness = clamp(nr.w, 0.04, 1.0);
  let ao = clamp(standardGBufferOcclusion(packedN), 0.0, 1.0);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);

  let albedo_metallic = decodeStandardReflectance(textureLoad(gbufferAlbedoPacked, vec2<i32>(pixel), 0).r);
  let base = albedo_metallic.rgb;
  let metallic = clamp(albedo_metallic.a, 0.0, 1.0);
  let refl = decodeStandardGBufferReflectance(albedo_metallic, textureLoad(gbufferSpecularPacked, vec2<i32>(pixel), 0).r, packedN);
  let f0_dielectric = refl.dielectricSpecular.rgb;
  let dielectric_f90 = refl.dielectricSpecular.a;`;
  }
  return `  let rawN = textureLoad(gbufferNormal, vec2<i32>(pixel), 0);
  if (!(depth > 0.0 && depth <= 1.0) || rawN.w < 0.5) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let normalMode = u32(max(u_baked.cam_pos_normal_mode.w, 0.0) + 0.5);
  let n = decodeKernelGBufferNormal(rawN.xyz, normalMode, u_baked.inv_view);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);

  let base = textureLoad(gbufferDiffuse, vec2<i32>(pixel), 0).rgb;
  let mr = textureLoad(gbufferMetalRough, vec2<i32>(pixel), 0);
  let metallic = clamp(mr.r, 0.0, 1.0);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let ao = clamp(mr.b, 0.0, 1.0);
  let f0_scalar = mr.a * 0.16;
  let spec_i = textureLoad(gbufferRoughness, vec2<i32>(pixel), 0).a;
  let f0_dielectric = vec3<f32>(f0_scalar);
  let dielectric_f90 = clamp(spec_i, 0.0, 1.0);`;
}

export function buildBakedFieldCompositeWgsl(mode: BakedFieldGBufferMode): string {
  const gbufBindings =
    mode === 'float'
      ? `@group(0) @binding(3) var gbufferNormal: texture_2d<f32>;
@group(0) @binding(4) var gbufferDiffuse: texture_2d<f32>;
@group(0) @binding(5) var gbufferMetalRough: texture_2d<f32>;
@group(0) @binding(6) var gbufferRoughness: texture_2d<f32>;`
      : `${KERNEL_WGSL_STANDARD_GBUFFER}
@group(0) @binding(3) var gbufferNormalPacked: texture_2d<u32>;
@group(0) @binding(4) var gbufferAlbedoPacked: texture_2d<u32>;
@group(0) @binding(5) var gbufferSpecularPacked: texture_2d<u32>;`;
  const decodeSurface = buildCompositeDecodeSurface(mode);
  return /* wgsl */ `
${WGSL_BAKED_VIEW_STRUCT}

struct FullscreenOutput {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vs_ray_diffuse(@builtin(vertex_index) index: u32) -> FullscreenOutput {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  var out: FullscreenOutput;
  out.position = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  return out;
}

@group(0) @binding(0) var<uniform> u_baked: BakedViewUniform;
@group(0) @binding(1) var<storage, read> irradianceOut: array<vec4<f32>>;
@group(0) @binding(2) var gbufferDepth: texture_depth_2d;
${gbufBindings}

${KERNEL_WGSL_IBL_ENERGY_COMP}

@fragment
fn fs_ray_diffuse_reconstructed_replace(in: FullscreenOutput) -> @location(0) vec4<f32> {
  let extent = textureDimensions(gbufferDepth);
  if (arrayLength(&irradianceOut) != extent.x * extent.y) { return vec4<f32>(0.0); }
  let pixel = vec2<u32>(in.position.xy);
  if (pixel.x >= extent.x || pixel.y >= extent.y) { return vec4<f32>(0.0); }
  let d = irradianceOut[pixel.y * extent.x + pixel.x];
  if (d.w != 1.0 || !all(d.xyz >= vec3<f32>(0.0)) || !all(d.xyz < vec3<f32>(1e30))) {
    return vec4<f32>(0.0);
  }
  let depth = textureLoad(gbufferDepth, vec2<i32>(pixel), 0);
${decodeSurface}
  let kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);

  let hemi_dir = u_baked.hemi_dir_pad.xyz;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_baked.ground_color_env.rgb, u_baked.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let sky_i = max(u_baked.sky_color_intensity.w, 0.0);
  var baseline_irr = hemi * sky_i;
  if (u_baked.ground_color_env.w > 0.5 && u_baked.env_sky_sh[6].w > 0.5) {
    let sh_lin = vec4<f32>(n, 1.0);
    let sh_quad = n.xyzz * n.yzzx;
    let sh_diff = n.x * n.x - n.y * n.y;
    let sh_a = vec3<f32>(
      dot(u_baked.env_sky_sh[0], sh_lin),
      dot(u_baked.env_sky_sh[1], sh_lin),
      dot(u_baked.env_sky_sh[2], sh_lin),
    );
    let sh_b = vec3<f32>(
      dot(u_baked.env_sky_sh[3], sh_quad),
      dot(u_baked.env_sky_sh[4], sh_quad),
      dot(u_baked.env_sky_sh[5], sh_quad),
    );
    baseline_irr += max(sh_a + sh_b + u_baked.env_sky_sh[6].xyz * sh_diff, vec3<f32>(0.0));
  }

  let exposure = max(u_baked.hemi_dir_pad.w, 0.0);
  let delta = (d.xyz - baseline_irr) * base * kd * ao * exposure;
  return vec4<f32>(delta, 0.0);
}
`;
}

interface BakedVolumeBuffers {
  field: BufferId | 0;
  irradiance: BufferId | 0;
  moments: BufferId | 0;
  meta: BufferId | 0;
}

interface BakedViewBuffers {
  width: number;
  height: number;
  half: boolean;
  output: BufferId | 0;
  gathered: BufferId | 0;
}

interface BakedGBufferBinding {
  readonly mode: BakedFieldGBufferMode;
  readonly gbufDepth: KernelGraphTextureHandle;
  readonly normalTex: KernelGraphTextureHandle;
  readonly deferredAlbedo: KernelGraphTextureHandle | undefined;
  readonly deferredSpecular: KernelGraphTextureHandle | undefined;
  readonly gbufDiffuse: KernelGraphTextureHandle | undefined;
  readonly gbufMetalRough: KernelGraphTextureHandle | undefined;
  readonly gbufRoughness: KernelGraphTextureHandle | undefined;
}

function resolveBakedGBufferBinding(
  targets: KernelPipelineTargets,
  compactOverride: boolean | undefined,
): BakedGBufferBinding | undefined {
  const deferredNormalPacked = targets.extras?.deferredGbufNormalPacked;
  const deferredAlbedo = targets.extras?.deferredGbufAlbedo;
  const deferredSpecular = targets.extras?.deferredGbufSpecular;
  const gbufNormal = targets.extras?.gbufNormal;
  const gbufDiffuse = targets.extras?.gbufDiffuse;
  const gbufMetalRough = targets.extras?.gbufMetalRough;
  const gbufRoughness = targets.extras?.gbufRoughness;
  const gbufDepth = targets.extras?.gbufDepth ?? targets.sceneDepth;
  if (gbufDepth === undefined) return undefined;

  if (
    deferredNormalPacked !== undefined &&
    deferredAlbedo !== undefined &&
    deferredSpecular !== undefined
  ) {
    const isCompact = compactOverride === true || deferredNormalPacked.format === 'r32uint';
    return {
      mode: isCompact ? 'packed-compact' : 'packed-full',
      gbufDepth,
      normalTex: deferredNormalPacked,
      deferredAlbedo,
      deferredSpecular,
      gbufDiffuse: undefined,
      gbufMetalRough: undefined,
      gbufRoughness: undefined,
    };
  }
  if (
    gbufNormal !== undefined &&
    gbufDiffuse !== undefined &&
    gbufMetalRough !== undefined &&
    gbufRoughness !== undefined
  ) {
    return {
      mode: 'float',
      gbufDepth,
      normalTex: gbufNormal,
      deferredAlbedo: undefined,
      deferredSpecular: undefined,
      gbufDiffuse,
      gbufMetalRough,
      gbufRoughness,
    };
  }
  return undefined;
}

function dispatchDims(elementCount: number): readonly [number, number] {
  const groups = Math.ceil(Math.max(1, elementCount) / 64);
  const gx = Math.min(groups, 65535);
  const gy = Math.ceil(groups / gx);
  return [gx, gy];
}

export function createBakedFieldKernelFeature(
  assets: KernelAssetApi,
  options: BakedFieldKernelFeatureOptions = {},
): Result<BakedFieldKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'baked-field';
  const stage = options.stage ?? 'after-opaque';
  const defaultHdrFormat = options.hdrFormat ?? 'rgba16float';
  const supportsCompute = options.supportsCompute !== false;

  interface BakedShaderSet {
    readonly gather: ShaderProgramId;
    readonly upsample: ShaderProgramId;
    readonly composite: ShaderProgramId;
  }
  const shaderSets = new Map<string, BakedShaderSet>();

  function ensureShaderSet(
    mode: BakedFieldGBufferMode,
    hdrFormat: GPUTextureFormat,
  ): Result<BakedShaderSet, KernelError> {
    const key = `${mode}:${hdrFormat}`;
    const existing = shaderSets.get(key);
    if (existing !== undefined) return ok(existing);
    const gatherShaderRes = assets.registerShaderProgram({
      code: buildBakedFieldGatherWgsl(mode),
      computeEntryPoint: 'gatherBakedField',
      layoutFamilyId: 0,
      label: `irradiance-field.gather-baked.${mode}`,
    });
    if (!gatherShaderRes.ok) return gatherShaderRes;

    const upsampleShaderRes = assets.registerShaderProgram({
      code: buildBakedFieldUpsampleWgsl(mode),
      computeEntryPoint: 'upsampleBakedField',
      layoutFamilyId: 0,
      label: `irradiance-field.upsample-baked.${mode}`,
    });
    if (!upsampleShaderRes.ok) {
      assets.destroyShaderProgram(gatherShaderRes.value);
      return upsampleShaderRes;
    }

    const compositeShaderRes = assets.registerShaderProgram({
      code: buildBakedFieldCompositeWgsl(mode),
      vertexEntryPoint: 'vs_ray_diffuse',
      fragmentEntryPoint: 'fs_ray_diffuse_reconstructed_replace',
      layoutFamilyId: 0,
      colorTargets: [
        {
          format: hdrFormat,
          blendState: {
            color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
          },
        },
      ],
      label: `baked-field.composite.${mode}`,
    });
    if (!compositeShaderRes.ok) {
      assets.destroyShaderProgram(gatherShaderRes.value);
      assets.destroyShaderProgram(upsampleShaderRes.value);
      return compositeShaderRes;
    }

    const created: BakedShaderSet = {
      gather: gatherShaderRes.value,
      upsample: upsampleShaderRes.value,
      composite: compositeShaderRes.value,
    };
    shaderSets.set(key, created);
    return ok(created);
  }

  const volBufs: BakedVolumeBuffers = { field: 0, irradiance: 0, moments: 0, meta: 0 };
  const viewBufs: BakedViewBuffers = { width: 0, height: 0, half: false, output: 0, gathered: 0 };

  let enabled = false;
  let resolution: BakedFieldResolution = 'half';
  let hasVolume = false;
  let disposed = false;
  const lastExecutedPasses: string[] = [];

  const uboF32 = new Float32Array(BAKED_VIEW_UNIFORM_FLOATS);
  const uboU32 = new Uint32Array(uboF32.buffer);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  function destroyVolumeBuffers(): void {
    if (volBufs.field !== 0) assets.destroyBuffer(volBufs.field);
    if (volBufs.irradiance !== 0) assets.destroyBuffer(volBufs.irradiance);
    if (volBufs.moments !== 0) assets.destroyBuffer(volBufs.moments);
    if (volBufs.meta !== 0) assets.destroyBuffer(volBufs.meta);
    volBufs.field = 0;
    volBufs.irradiance = 0;
    volBufs.moments = 0;
    volBufs.meta = 0;
    hasVolume = false;
  }

  function destroyGatheredBuffer(): void {
    if (viewBufs.gathered !== 0) {
      assets.destroyBuffer(viewBufs.gathered);
      viewBufs.gathered = 0;
    }
  }

  function destroyViewBuffers(): void {
    destroyGatheredBuffer();
    if (viewBufs.output !== 0) {
      assets.destroyBuffer(viewBufs.output);
      viewBufs.output = 0;
    }
    viewBufs.width = 0;
    viewBufs.height = 0;
    viewBufs.half = false;
  }

  function ensureViewBuffers(width: number, height: number): boolean {
    if (!supportsCompute) return false;
    const half = resolution === 'half';
    const sameExtent =
      viewBufs.output !== 0 && viewBufs.width === width && viewBufs.height === height;
    if (!sameExtent) {
      destroyViewBuffers();
      const outRes = assets.createBuffer({
        label: 'baked-field.output',
        size: Math.max(16, width * height * 16),
        usage: BUFFER_USAGE_STORAGE_COPY_DST,
      });
      if (!outRes.ok) return false;
      viewBufs.output = outRes.value;
      viewBufs.width = width;
      viewBufs.height = height;
      viewBufs.half = false;
    }
    if (half) {
      if (viewBufs.gathered === 0 || !viewBufs.half) {
        destroyGatheredBuffer();
        const gw = Math.ceil(width / 2);
        const gh = Math.ceil(height / 2);
        const gRes = assets.createBuffer({
          label: 'baked-field.gathered',
          size: Math.max(16, gw * gh * 16),
          usage: BUFFER_USAGE_STORAGE_COPY_DST,
        });
        if (!gRes.ok) return false;
        viewBufs.gathered = gRes.value;
        viewBufs.half = true;
      }
    } else {
      destroyGatheredBuffer();
      viewBufs.half = false;
    }
    return true;
  }

  function resolveDims(frame: KernelStandardPipelineFrame): readonly [number, number] {
    const scale =
      frame.renderScale !== undefined && frame.renderScale > 0 && frame.renderScale < 0.999
        ? frame.renderScale
        : 1;
    return [
      Math.max(1, Math.round(frame.width * scale)),
      Math.max(1, Math.round(frame.height * scale)),
    ];
  }

  function packUniforms(frame: KernelStandardPipelineFrame, rw: number, rh: number): void {
    const gw = resolution === 'half' ? Math.ceil(rw / 2) : rw;
    const gh = resolution === 'half' ? Math.ceil(rh / 2) : rh;
    kernelMat4Invert(frame.camera.viewProj, invVpScratch);
    if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
      kernelMat4Invert(frame.camera.view, invViewScratch);
    } else {
      invViewScratch.set(identityMat);
    }
    uboF32.set(invVpScratch, 0);
    uboF32.set(invViewScratch, 16);
    uboF32[32] = frame.camera.position[0];
    uboF32[33] = frame.camera.position[1];
    uboF32[34] = frame.camera.position[2];
    uboF32[35] =
      frame.gbufferNormalMode === 'world' ? 2 : frame.gbufferNormalMode === 'view-packed' ? 1 : 0;
    uboU32[36] = gw;
    uboU32[37] = gh;
    uboU32[38] = rw;
    uboU32[39] = rh;

    const sky = frame.skylight;
    const skyRgb = sky?.skyColor ?? [0, 0, 0];
    const groundRgb = sky?.groundColor ?? skyRgb;
    const skyIntensity = sky?.intensity ?? 0;
    const hemiDir = sky?.direction ?? [0, 1, 0];
    uboF32[40] = skyRgb[0];
    uboF32[41] = skyRgb[1];
    uboF32[42] = skyRgb[2];
    uboF32[43] = skyIntensity;
    uboF32[44] = groundRgb[0];
    uboF32[45] = groundRgb[1];
    uboF32[46] = groundRgb[2];
    uboF32[47] = frame.envCubeTextureId !== undefined ? 1 : 0;
    uboF32[48] = hemiDir[0];
    uboF32[49] = hemiDir[1];
    uboF32[50] = hemiDir[2];
    uboF32[51] = frame.camera.exposure ?? 1.0;

    if (frame.envSkySh !== undefined && frame.envSkySh.length >= 28) {
      uboF32.set(frame.envSkySh.subarray(0, 28), 52);
    } else {
      uboF32.fill(0, 52, 80);
    }
  }

  function isActive(frame: KernelStandardPipelineFrame): boolean {
    return supportsCompute && !disposed && enabled && hasVolume && !frame.compositeOnly;
  }

  let uboOffset = 0;
  let uboLength = 0;
  let gatherBg: BindingSetId | 0 = 0;
  let upsampleBg: BindingSetId | 0 = 0;
  let compositeBg: BindingSetId | 0 = 0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.projected-decals', 'kernel.capsule-shadow', 'kernel.pcss-contact'],
    before: [
      'kernel.subsurface-scatter',
      'kernel.tsr-opaque',
      'kernel.tsr.opaque',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    install(builder, targets) {
      if (!supportsCompute) return ok(undefined);
      const binding = resolveBakedGBufferBinding(targets, options.compactGBuffer);
      if (binding === undefined) return ok(undefined);

      const targetColor = targets.currentColor ?? targets.sceneColor;
      const targetsWithHdr = targets as KernelPipelineTargets & {
        readonly hdrFormat?: GPUTextureFormat | undefined;
      };
      const effectiveHdrFormat =
        targetsWithHdr.hdrFormat ?? options.hdrFormat ?? targetColor.format ?? defaultHdrFormat;

      const shadersRes = ensureShaderSet(binding.mode, effectiveHdrFormat);
      if (!shadersRes.ok) return shadersRes;
      const shaders = shadersRes.value;
      const usePacked = binding.mode !== 'float';
      const depthView: KernelGraphTextureViewHandle = builder.view(binding.gbufDepth, {
        aspect: 'depth-only',
      });

      const pGather = builder.addComputePass('baked-field.gather', {
        when: (frame) => isActive(frame),
        textureReads: [depthView, binding.normalTex],
        prepare(frame, res) {
          gatherBg = 0;
          const [rw, rh] = resolveDims(frame);
          if (!ensureViewBuffers(rw, rh)) return;
          packUniforms(frame, rw, rh);
          const slice = res.writeUniform(uboBytes);
          uboOffset = slice.offset;
          uboLength = slice.length;
          const gatherTarget = resolution === 'half' ? viewBufs.gathered : viewBufs.output;
          if (gatherTarget === 0) return;
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboOffset, uboLength);
          b.bindBuffer(1, volBufs.field as BufferId);
          b.bindBuffer(2, volBufs.irradiance as BufferId);
          b.bindBuffer(3, volBufs.moments as BufferId);
          b.bindBuffer(4, volBufs.meta as BufferId);
          res.bindTexture(b, 5, depthView);
          res.bindTexture(b, 6, binding.normalTex);
          b.bindBuffer(7, gatherTarget);
          gatherBg = b.finish();
        },
        encode(pass, frame) {
          if (gatherBg === 0) return;
          const [rw, rh] = resolveDims(frame);
          const gw = resolution === 'half' ? Math.ceil(rw / 2) : rw;
          const gh = resolution === 'half' ? Math.ceil(rh / 2) : rh;
          const [gx, gy] = dispatchDims(gw * gh);
          pass.dispatch(shaders.gather, gatherBg, 0, 0, gx, gy, 1);
          lastExecutedPasses.push('baked-field.gather');
        },
      });
      if (!pGather.ok) return pGather;

      const pUpsample = builder.addComputePass('baked-field.upsample', {
        when: (frame) => isActive(frame) && resolution === 'half',
        textureReads: [depthView, binding.normalTex],
        prepare(_frame, res) {
          upsampleBg = 0;
          if (viewBufs.gathered === 0 || viewBufs.output === 0) return;
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboOffset, uboLength);
          b.bindBuffer(1, volBufs.field as BufferId);
          b.bindBuffer(2, volBufs.irradiance as BufferId);
          b.bindBuffer(3, volBufs.moments as BufferId);
          b.bindBuffer(4, volBufs.meta as BufferId);
          res.bindTexture(b, 5, depthView);
          res.bindTexture(b, 6, binding.normalTex);
          b.bindBuffer(7, viewBufs.gathered);
          b.bindBuffer(8, viewBufs.output);
          upsampleBg = b.finish();
        },
        encode(pass, frame) {
          if (upsampleBg === 0) return;
          const [rw, rh] = resolveDims(frame);
          const [gx, gy] = dispatchDims(rw * rh);
          pass.dispatch(shaders.upsample, upsampleBg, 0, 0, gx, gy, 1);
          lastExecutedPasses.push('baked-field.upsample');
        },
      });
      if (!pUpsample.ok) return pUpsample;

      const compositeReads: readonly (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[] =
        usePacked
          ? [
              depthView,
              binding.normalTex,
              binding.deferredAlbedo as KernelGraphTextureHandle,
              binding.deferredSpecular as KernelGraphTextureHandle,
            ]
          : [
              depthView,
              binding.normalTex,
              binding.gbufDiffuse as KernelGraphTextureHandle,
              binding.gbufMetalRough as KernelGraphTextureHandle,
              binding.gbufRoughness as KernelGraphTextureHandle,
            ];
      return builder.addRasterPass('baked-field.composite', {
        when: (frame) => isActive(frame),
        colorAttachments: [{ target: targetColor, loadOp: 'load', storeOp: 'store' }],
        reads: compositeReads,
        prepare(_frame, res) {
          compositeBg = 0;
          if (viewBufs.output === 0) return;
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboOffset, uboLength);
          b.bindBuffer(1, viewBufs.output);
          res.bindTexture(b, 2, depthView);
          if (usePacked) {
            res.bindTexture(b, 3, binding.normalTex);
            res.bindTexture(b, 4, binding.deferredAlbedo as KernelGraphTextureHandle);
            res.bindTexture(b, 5, binding.deferredSpecular as KernelGraphTextureHandle);
          } else {
            res.bindTexture(b, 3, binding.normalTex);
            res.bindTexture(b, 4, binding.gbufDiffuse as KernelGraphTextureHandle);
            res.bindTexture(b, 5, binding.gbufMetalRough as KernelGraphTextureHandle);
            res.bindTexture(b, 6, binding.gbufRoughness as KernelGraphTextureHandle);
          }
          compositeBg = b.finish();
        },
        encode(pass) {
          if (compositeBg === 0) return;
          pass.drawFullscreen(shaders.composite, compositeBg);
          lastExecutedPasses.push('baked-field.composite');
        },
      });
    },
  };

  return ok({
    feature,
    supportsCompute,
    isSupported() {
      return supportsCompute && !disposed;
    },
    setVolume(
      volume: BakedFieldVolumeUpload | undefined,
    ): Result<{ readonly bytes: number }, KernelError> {
      destroyVolumeBuffers();
      if (!supportsCompute || volume === undefined || disposed) {
        return ok({ bytes: 0 });
      }
      const fieldBytes = packBakedFieldUniform(volume);
      const irrBytes = new Uint8Array(
        volume.irradianceBlocks.buffer,
        volume.irradianceBlocks.byteOffset,
        volume.irradianceBlocks.byteLength,
      );
      const momBytes = new Uint8Array(
        volume.moments.buffer,
        volume.moments.byteOffset,
        volume.moments.byteLength,
      );
      const metaBytes = new Uint8Array(
        volume.meta.buffer,
        volume.meta.byteOffset,
        volume.meta.byteLength,
      );

      const fRes = assets.createBuffer(
        {
          label: 'baked-field.field',
          size: fieldBytes.byteLength,
          usage: BUFFER_USAGE_UNIFORM_COPY_DST,
        },
        fieldBytes,
      );
      if (!fRes.ok) return fRes;
      volBufs.field = fRes.value;

      const iRes = assets.createBuffer(
        {
          label: 'baked-field.irradiance',
          size: irrBytes.byteLength,
          usage: BUFFER_USAGE_STORAGE_COPY_DST,
        },
        irrBytes,
      );
      if (!iRes.ok) {
        destroyVolumeBuffers();
        return iRes;
      }
      volBufs.irradiance = iRes.value;

      const mRes = assets.createBuffer(
        {
          label: 'baked-field.moments',
          size: momBytes.byteLength,
          usage: BUFFER_USAGE_STORAGE_COPY_DST,
        },
        momBytes,
      );
      if (!mRes.ok) {
        destroyVolumeBuffers();
        return mRes;
      }
      volBufs.moments = mRes.value;

      const tRes = assets.createBuffer(
        {
          label: 'baked-field.meta',
          size: metaBytes.byteLength,
          usage: BUFFER_USAGE_STORAGE_COPY_DST,
        },
        metaBytes,
      );
      if (!tRes.ok) {
        destroyVolumeBuffers();
        return tRes;
      }
      volBufs.meta = tRes.value;

      hasVolume = true;
      return ok({ bytes: irrBytes.byteLength + momBytes.byteLength + metaBytes.byteLength });
    },
    setResolution(next: BakedFieldResolution): void {
      resolution = next;
    },
    setEnabled(next: boolean): void {
      enabled = next;
    },
    resetExecutedPasses(): void {
      lastExecutedPasses.length = 0;
    },
    getLastExecutedPasses(): readonly string[] {
      return lastExecutedPasses;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      enabled = false;
      destroyVolumeBuffers();
      destroyViewBuffers();
      for (const set of shaderSets.values()) {
        assets.destroyShaderProgram(set.gather);
        assets.destroyShaderProgram(set.upsample);
        assets.destroyShaderProgram(set.composite);
      }
      shaderSets.clear();
    },
  });
}
