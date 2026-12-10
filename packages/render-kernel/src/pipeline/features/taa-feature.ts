import { getRegisteredSceneVelocitySource } from './scene-velocity-feature';
// Temporal Anti-Aliasing (TAA) KernelRenderFeature on KernelRenderGraph:
//   - Halton(2, 3) sub-pixel jitter sequence helper for camera projection jitter
//   - Reprojection via `prevViewProj * invCurrViewProj` using scene depth
//   - 3x3 YCoCg variance clipping neighborhood clamp + Reinhard luminance-weighted temporal resolve
//   - Managed double-buffered RGBA16F history via `TemporalHistoryPool`
// Executes identically across Dawn WebGPU and Native Rust wgpu (Metal/DX12/Vulkan).

import { TAA_SCENE_VELOCITY_KERNEL_WGSL } from '@forgeax/engine-shader';
import type { KernelOwnedAssetApi } from '../../contract.js';
import {
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
} from './scene-velocity-feature.js';

/** Authoritative temporal view history reset reasons matching `temporal/temporal-view.ts`. */
export type TemporalViewResetReason =
  | 'first-frame'
  | 'camera-switch'
  | 'history-version-changed'
  | 'projection-kind-changed'
  | 'projection-range-changed'
  | 'extent-changed'
  | 'discontinuity';

export interface TemporalViewEvaluationInput {
  readonly viewId: string;
  readonly historyVersion: number;
  readonly projection: 'perspective' | 'orthographic';
  readonly near: number;
  readonly far: number;
  readonly width: number;
  readonly height: number;
  readonly discontinuity?: boolean | undefined;
}

export interface TemporalViewHistorySnapshot {
  viewId: string;
  historyVersion: number;
  projection: 'perspective' | 'orthographic';
  near: number;
  far: number;
  width: number;
  height: number;
  readonly prevUnjitteredViewProj: Float32Array;
  hasSubmitted: boolean;
}

export function createTemporalViewHistorySnapshot(): TemporalViewHistorySnapshot {
  return {
    viewId: '',
    historyVersion: 0,
    projection: 'perspective',
    near: Number.NaN,
    far: Number.NaN,
    width: 0,
    height: 0,
    prevUnjitteredViewProj: new Float32Array(16),
    hasSubmitted: false,
  };
}

export function evaluateTemporalViewResetReason(
  current: TemporalViewEvaluationInput,
  previous: TemporalViewHistorySnapshot | undefined,
): TemporalViewResetReason | undefined {
  if (previous === undefined || !previous.hasSubmitted) return 'first-frame';
  if (current.discontinuity === true) return 'discontinuity';
  if (previous.viewId !== current.viewId) return 'camera-switch';
  if (previous.historyVersion !== current.historyVersion) return 'history-version-changed';
  if (previous.projection !== current.projection) return 'projection-kind-changed';
  if (!Object.is(previous.near, current.near) || !Object.is(previous.far, current.far)) {
    return 'projection-range-changed';
  }
  if (previous.width !== current.width || previous.height !== current.height) {
    return 'extent-changed';
  }
  return undefined;
}

export function commitTemporalViewHistory(
  snapshot: TemporalViewHistorySnapshot,
  current: TemporalViewEvaluationInput,
  unjitteredViewProj: ArrayLike<number>,
): void {
  snapshot.viewId = current.viewId;
  snapshot.historyVersion = current.historyVersion;
  snapshot.projection = current.projection;
  snapshot.near = current.near;
  snapshot.far = current.far;
  snapshot.width = current.width;
  snapshot.height = current.height;
  snapshot.prevUnjitteredViewProj.set(unjitteredViewProj, 0);
  snapshot.hasSubmitted = true;
}

export function deriveTemporalViewEvaluationInput(
  frame: KernelStandardPipelineFrame,
  width: number,
  height: number,
  viewIdOverride?: string,
): TemporalViewEvaluationInput {
  const cam = frame.camera;
  const isOrtho =
    cam.projection === 'orthographic' || (cam.proj !== undefined && (cam.proj[15] ?? 0) > 0.5);
  return {
    viewId: viewIdOverride ?? cam.viewHistoryKey ?? 'default',
    historyVersion: cam.historyVersion ?? 0,
    projection: isOrtho ? 'orthographic' : 'perspective',
    near: cam.near ?? 0.1,
    far: cam.far ?? 1000,
    width,
    height,
    discontinuity: cam.skipTemporal === true || cam.hasLodTransition === true,
  };
}

/**
 * Infinite-far-safe Reverse-Z linear view depth (`DTL-P0-6`):
 * - Perspective infinite (`!Number.isFinite(far)` or `far <= 0`): `near / max(deviceZ, 1e-6)`
 * - Perspective finite: `(near * far) / max(near + deviceZ * (far - near), 1e-6)`
 * - Orthographic: `far - deviceZ * (far - near)`
 */
export function linearizeReverseZDepth(
  deviceZ: number,
  near: number,
  far: number,
  isOrtho = false,
): number {
  const d = Math.max(0, Math.min(1, deviceZ));
  if (isOrtho) {
    const safeFar = Number.isFinite(far) ? far : near + 1000;
    return safeFar - d * (safeFar - near);
  }
  if (!Number.isFinite(far) || far <= 0) {
    return near / Math.max(d, 1e-6);
  }
  return (near * far) / Math.max(near + d * (far - near), 1e-6);
}

/** Standard Halton radical-inverse sequence in `(0, 1)`. */
export function haltonSequence(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, index | 0);
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

/**
 * Computes Halton(2, 3) sub-pixel jitter offsets in WebGPU NDC space (`[-1/w, +1/w]`, `[-1/h, +1/h]`,
 * with `+Y` up inverse of pixel `+Y` down) for clip-space X/Y translation (`out[0] * wRow`, `out[1] * wRow`)
 * or `camera.jitterNdc`.
 */
export function haltonJitterNdc(
  frameIndex: number,
  width: number,
  height: number,
  out: [number, number],
  period = 16,
): [number, number] {
  const sample = (Math.abs(frameIndex | 0) % Math.max(1, period | 0)) + 1;
  const jx = (haltonSequence(sample, 2) - 0.5) * 2;
  const jy = (haltonSequence(sample, 3) - 0.5) * 2;
  out[0] = width > 0 ? jx / width : 0;
  // WebGPU NDC is +Y up (inverse of pixel +Y down).
  out[1] = height > 0 ? -jy / height : 0;
  return out;
}

function buildTaaResolveWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct TaaUniforms {
  inv_curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  // x: blendFactor, y: varianceGamma, z: historyValid (0 or 1), w: stationaryFlag
  params: vec4<f32>,
  // xy: invResolution, z: near, w: finiteFar (0.0 signals infinite Reverse-Z)
  screen: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_taa: TaaUniforms;
@group(0) @binding(1) var t_curr: texture_2d<f32>;
@group(0) @binding(2) var t_hist: texture_2d<f32>;
@group(0) @binding(3) var t_depth: ${depthType};
@group(0) @binding(4) var s_lin: sampler;

fn rgb_to_ycocg(c: vec3<f32>) -> vec3<f32> {
  let y = 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
  let co = 0.5 * c.r - 0.5 * c.b;
  let cg = -0.25 * c.r + 0.5 * c.g - 0.25 * c.b;
  return vec3<f32>(y, co, cg);
}

fn ycocg_to_rgb(c: vec3<f32>) -> vec3<f32> {
  let r = c.x + c.y - c.z;
  let g = c.x + c.z;
  let b = c.x - c.y - c.z;
  return max(vec3<f32>(r, g, b), vec3<f32>(0.0));
}

fn luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn reinhard_tonemap(c: vec3<f32>) -> vec3<f32> {
  return c / (1.0 + luma(max(c, vec3<f32>(0.0))));
}

fn reinhard_inverse(c: vec3<f32>) -> vec3<f32> {
  return c / max(1.0 - luma(c), 1e-4);
}

// Infinite-far-safe Reverse-Z linear depth (finite far > 0 vs infinite far == 0).
fn taa_linear_reverse_z(device_z: f32, near_p: f32, finite_far: f32) -> f32 {
  if (finite_far <= 0.0) {
    return near_p / max(device_z, 1e-6);
  }
  return (near_p * finite_far) / max(near_p + device_z * (finite_far - near_p), 1e-6);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_curr, 0));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  let curr_rgba = textureSampleLevel(t_curr, s_lin, in.uv, 0.0);
  let curr_rgb = max(curr_rgba.rgb, vec3<f32>(0.0));

  if (u_taa.params.z < 0.5) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  var closest_depth = textureLoad(t_depth, dp, 0);
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let sp = clamp(dp + vec2<i32>(dx, dy), vec2<i32>(0), d_dims - vec2<i32>(1));
      closest_depth = max(closest_depth, textureLoad(t_depth, sp, 0));
    }
  }

  let ndc_curr = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, closest_depth, 1.0);
  let wp_h = u_taa.inv_curr_vp * ndc_curr;
  // Homogeneous reprojection handles both finite points and infinite Reverse-Z sky (wp_h.w == 0)
  // without dividing by zero or producing Infinity/Infinity NaN.
  let sign_w = select(1.0, -1.0, wp_h.w < 0.0);
  let prev_clip = u_taa.prev_vp * (wp_h * sign_w);
  if (prev_clip.w <= 1e-4) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }
  let prev_ndc = prev_clip.xy / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);

  if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }

  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let sp = clamp(px + vec2<i32>(ox, oy), vec2<i32>(0), dims - vec2<i32>(1));
      let s_rgb = reinhard_tonemap(max(textureLoad(t_curr, sp, 0).rgb, vec3<f32>(0.0)));
      let s_ycc = rgb_to_ycocg(s_rgb);
      m1 = m1 + s_ycc;
      m2 = m2 + s_ycc * s_ycc;
    }
  }
  let mean = m1 / 9.0;
  let variance = max(m2 / 9.0 - mean * mean, vec3<f32>(0.0));
  let sigma = sqrt(variance);
  let gamma = max(u_taa.params.y, 0.5);
  let box_min = mean - sigma * gamma;
  let box_max = mean + sigma * gamma;

  var hist_raw = vec3<f32>(0.0);
  if (u_taa.params.w > 0.5) {
    let h_dims = vec2<i32>(textureDimensions(t_hist, 0));
    let h_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), h_dims - vec2<i32>(1));
    hist_raw = max(textureLoad(t_hist, h_px, 0).rgb, vec3<f32>(0.0));
    if (all(abs(hist_raw - curr_rgb) < vec3<f32>(1e-5))) {
      return vec4<f32>(curr_rgb, curr_rgba.a);
    }
  } else {
    hist_raw = max(textureSampleLevel(t_hist, s_lin, prev_uv, 0.0).rgb, vec3<f32>(0.0));
  }
  let hist_ycc = clamp(rgb_to_ycocg(reinhard_tonemap(hist_raw)), box_min, box_max);
  let curr_ycc = rgb_to_ycocg(reinhard_tonemap(curr_rgb));

  let blend = clamp(u_taa.params.x, 0.0, 0.96);
  let resolved_ycc = mix(curr_ycc, hist_ycc, blend);
  let resolved_rgb = reinhard_inverse(ycocg_to_rgb(resolved_ycc));
  return vec4<f32>(resolved_rgb, curr_rgba.a);
}
`;
}

function readDepthTextureSampleCount(
  builder: unknown,
  depthTex: KernelGraphTextureHandle,
  resolved1x: KernelGraphTextureHandle | undefined,
  targets: KernelPipelineTargets,
): 1 | 4 {
  const handleSamples = (depthTex as { readonly sampleCount?: number }).sampleCount;
  if (typeof handleSamples === 'number') {
    return handleSamples > 1 ? 4 : 1;
  }
  const declared = (builder as { readonly textures?: readonly { readonly sampleCount?: number }[] })
    .textures?.[depthTex.id]?.sampleCount;
  if (typeof declared === 'number') {
    return declared > 1 ? 4 : 1;
  }
  if (resolved1x !== undefined || targets.extras?.['msaa-center-only'] !== undefined) {
    return 1;
  }
  return targets.extras?.msaaColor !== undefined ? 4 : 1;
}

function resolveTaaDepthSource(
  builder: unknown,
  targets: KernelPipelineTargets,
): {
  readonly depthTex: KernelGraphTextureHandle | undefined;
  readonly isMsaaDepth: boolean;
} {
  const resolved1x =
    targets.extras?.['opaque-depth'] ?? targets.resolvedDepth ?? targets.extras?.resolvedDepth;
  const depthTex = resolved1x ?? targets.sceneDepth;
  if (depthTex === undefined) {
    return { depthTex: undefined, isMsaaDepth: false };
  }
  const sampleCount = readDepthTextureSampleCount(builder, depthTex, resolved1x, targets);
  return { depthTex, isMsaaDepth: sampleCount > 1 };
}

function resolveTaaSecondaryReactivity(
  targets: KernelPipelineTargets,
): KernelGraphTextureHandle | undefined {
  return (
    targets.extras?.['secondary-reactivity'] ??
    targets.extras?.ssrSecondaryReactivity ??
    targets.extras?.[SCENE_SECONDARY_REACTIVITY_EXTRA_KEY]
  );
}

interface TaaVelHistoryHandles {
  readonly histCRead: KernelGraphTextureHandle;
  readonly histCWrite: KernelGraphTextureHandle;
  readonly histTRead: KernelGraphTextureHandle;
  readonly histTWrite: KernelGraphTextureHandle;
  readonly histSRead: KernelGraphTextureHandle;
  readonly histSWrite: KernelGraphTextureHandle;
  readonly histFRead: KernelGraphTextureHandle;
  readonly histFWrite: KernelGraphTextureHandle;
}

type TaaVelSlotGetter = (frame: KernelStandardPipelineFrame) =>
  | {
      readonly c: TemporalHistorySlot;
      readonly t: TemporalHistorySlot;
      readonly s: TemporalHistorySlot;
      readonly f: TemporalHistorySlot;
    }
  | undefined;

function importTaaVelocityHistoryTargets(
  builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
  prefix: string,
  hdrFormat: GPUTextureFormat,
  ensureVelSlots: TaaVelSlotGetter,
): TaaVelHistoryHandles | undefined {
  const histCRead = builder.importTexture(
    `${prefix}.vel.c-read`,
    { format: hdrFormat },
    (fr) => ensureVelSlots(fr)?.c.read ?? (0 as never),
  );
  const histCWrite = builder.importTexture(
    `${prefix}.vel.c-write`,
    { format: hdrFormat },
    (fr) => ensureVelSlots(fr)?.c.write ?? (0 as never),
  );
  const histTRead = builder.importTexture(
    `${prefix}.vel.t-read`,
    { format: 'rgba16float' },
    (fr) => ensureVelSlots(fr)?.t.read ?? (0 as never),
  );
  const histTWrite = builder.importTexture(
    `${prefix}.vel.t-write`,
    { format: 'rgba16float' },
    (fr) => ensureVelSlots(fr)?.t.write ?? (0 as never),
  );
  const histSRead = builder.importTexture(
    `${prefix}.vel.s-read`,
    { format: 'r16float' },
    (fr) => ensureVelSlots(fr)?.s.read ?? (0 as never),
  );
  const histSWrite = builder.importTexture(
    `${prefix}.vel.s-write`,
    { format: 'r16float' },
    (fr) => ensureVelSlots(fr)?.s.write ?? (0 as never),
  );
  const histFRead = builder.importTexture(
    `${prefix}.vel.f-read`,
    { format: 'rgba16float' },
    (fr) => ensureVelSlots(fr)?.f.read ?? (0 as never),
  );
  const histFWrite = builder.importTexture(
    `${prefix}.vel.f-write`,
    { format: 'rgba16float' },
    (fr) => ensureVelSlots(fr)?.f.write ?? (0 as never),
  );
  const all = [
    histCRead,
    histCWrite,
    histTRead,
    histTWrite,
    histSRead,
    histSWrite,
    histFRead,
    histFWrite,
  ];
  if (all.some((r) => !r.ok)) return undefined;
  return {
    histCRead: histCRead.unwrap(),
    histCWrite: histCWrite.unwrap(),
    histTRead: histTRead.unwrap(),
    histTWrite: histTWrite.unwrap(),
    histSRead: histSRead.unwrap(),
    histSWrite: histSWrite.unwrap(),
    histFRead: histFRead.unwrap(),
    histFWrite: histFWrite.unwrap(),
  };
}

function matricesMatchTolerance(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-6) return false;
  }
  return true;
}

export interface TaaSceneVelocitySource {
  getVelocityViewBytes(): Uint8Array;
  isHistoryValid(): boolean;
}

export interface TaaKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Weight given to history (default `0.85`). */
  readonly blendFactor?: number | undefined;
  /** YCoCg neighborhood variance clipping factor (default `1.25`). */
  readonly varianceClipGamma?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly sceneVelocityProvider?: (() => TaaSceneVelocitySource | undefined) | undefined;
}

export interface TaaKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Invalidates accumulated temporal history (e.g., on camera cut). */
  resetHistory(): void;
  setBlendFactor(blend: number): void;
  setSceneVelocityProvider(provider: (() => TaaSceneVelocitySource | undefined) | undefined): void;
  /** Returns the most recently evaluated `TemporalViewResetReason` (or `undefined` when history remained valid). */
  getLastResetReason(): TemporalViewResetReason | undefined;
  dispose(): void;
}

/**
 * Creates a Temporal Anti-Aliasing (`TaaKernelFeature`) running directly on `KernelRenderGraph`
 * with `TemporalHistoryPool` ping-pong storage and YCoCg variance clipping.
 */
export function createTaaKernelFeature(
  assets: KernelOwnedAssetApi,
  options: TaaKernelFeatureOptions = {},
): Result<TaaKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.taa';
  const ownsPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);

  const shaderRes = assets.registerShaderProgram({
    code: buildTaaResolveWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.resolve`,
  });
  if (!shaderRes.ok) {
    if (ownsPool) historyPool.dispose();
    return shaderRes;
  }
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${prefix}.sampler`,
  });
  if (!samplerRes.ok) {
    assets.destroyShaderProgram(shaderRes.value);
    if (ownsPool) historyPool.dispose();
    return samplerRes;
  }
  const nearestSamplerRes = assets.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${prefix}.nearest-sampler`,
  });
  if (!nearestSamplerRes.ok) {
    assets.destroySampler(samplerRes.value);
    assets.destroyShaderProgram(shaderRes.value);
    if (ownsPool) historyPool.dispose();
    return nearestSamplerRes;
  }

  const resolveShader: ShaderProgramId = shaderRes.value;
  // Lazy-compiled ONLY when `depthTex` actually has `sampleCount > 1` (prevents WebGL2 crash).
  let resolveMsaaShader: ShaderProgramId | undefined;
  const ensureResolveMsaaShader = (): ShaderProgramId => {
    if (resolveMsaaShader !== undefined) return resolveMsaaShader;
    const msaaRes = assets.registerShaderProgram({
      code: buildTaaResolveWgsl(true),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: `${prefix}.resolve.msaa`,
    });
    resolveMsaaShader = msaaRes.ok ? msaaRes.value : resolveShader;
    return resolveMsaaShader;
  };

  const linearSampler: SamplerId = samplerRes.value;
  const nearestSampler: SamplerId = nearestSamplerRes.value;
  let velocityTaaShader: ShaderProgramId | undefined;
  let dummyBlackTex: TextureId | undefined;
  let sceneVelocityProvider = options.sceneVelocityProvider;
  const ensureVelocityTaaResources = ():
    | { shader: ShaderProgramId; black: TextureId }
    | undefined => {
    if (velocityTaaShader === undefined) {
      const res = assets.registerShaderProgram({
        code: TAA_SCENE_VELOCITY_KERNEL_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [hdrFormat, 'rgba16float', 'r16float', 'rgba16float'],
        label: `${prefix}.scene-velocity.resolve`,
      });
      if (!res.ok) return undefined;
      velocityTaaShader = res.value;
    }
    if (dummyBlackTex === undefined) {
      const tRes = assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: 0x04 | 0x02,
          label: `${prefix}.black-1x1`,
        },
        new Uint8Array([0, 0, 0, 0]),
      );
      if (!tRes.ok) return undefined;
      dummyBlackTex = tRes.value;
    }
    return { shader: velocityTaaShader, black: dummyBlackTex };
  };
  const velParamsU32 = new Uint32Array(12);
  const velParamsF32 = new Float32Array(velParamsU32.buffer);
  const velParamsBytes = new Uint8Array(velParamsU32.buffer);
  let temporalFrameIndex = 0;

  const uboF32 = new Float32Array(40); // inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4)
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invCurrVp = new Float32Array(16);
  const pendingCommitVp = new Float32Array(16);
  const viewStates = new Map<string, TemporalViewHistorySnapshot>();
  let lastSubmittedViewId: string | undefined;
  let lastResetReason: TemporalViewResetReason | undefined;
  let blendFactor = options.blendFactor ?? 0.85;
  const varianceGamma = options.varianceClipGamma ?? 1.25;
  const historyKey = `${prefix}.color-history`;
  const slotKeyForFrame = (frame: KernelStandardPipelineFrame): string =>
    frame.camera.viewHistoryKey !== undefined
      ? `${historyKey}:${frame.camera.viewHistoryKey}`
      : historyKey;

  const getOrCreateViewHistory = (
    key: string,
    evalInput: TemporalViewEvaluationInput,
  ): {
    readonly state: TemporalViewHistorySnapshot;
    readonly resetReason: TemporalViewResetReason | undefined;
  } => {
    let state = viewStates.get(key);
    if (state === undefined) {
      state = createTemporalViewHistorySnapshot();
      viewStates.set(key, state);
    }
    if (!state.hasSubmitted) {
      const reason: TemporalViewResetReason =
        lastSubmittedViewId !== undefined && lastSubmittedViewId !== evalInput.viewId
          ? 'camera-switch'
          : 'first-frame';
      return { state, resetReason: reason };
    }
    return { state, resetReason: evaluateTemporalViewResetReason(evalInput, state) };
  };

  const invalidateVelSlots = (baseKey: string): void => {
    historyPool.invalidate(`${baseKey}:c`);
    historyPool.invalidate(`${baseKey}:t`);
    historyPool.invalidate(`${baseKey}:s`);
    historyPool.invalidate(`${baseKey}:f`);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'before-post',
    after: ['kernel.gtao'],
    before: [
      'kernel.auto-exposure.half',
      'kernel.auto-exposure',
      'kernel.outline',
      'kernel.camera-post-effects',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const { depthTex, isMsaaDepth } = resolveTaaDepthSource(builder, targets);
      if (depthTex === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(depthTex, { aspect: 'depth-only' });
      const sceneVelTex = targets.extras?.[SCENE_VELOCITY_EXTRA_KEY];
      const sceneCovTex = targets.extras?.[SCENE_COVERAGE_EXTRA_KEY];
      const secondaryReactivityTex = resolveTaaSecondaryReactivity(targets);
      const hasSecondaryReactivity = secondaryReactivityTex !== undefined;

      const registeredVelSource = getRegisteredSceneVelocitySource(targets);
      if (
        sceneVelTex !== undefined &&
        (sceneVelocityProvider !== undefined || registeredVelSource !== undefined) &&
        !isMsaaDepth
      ) {
        const velRes = ensureVelocityTaaResources();
        if (velRes !== undefined) {
          const ensureVelSlots = (frame: KernelStandardPipelineFrame) => {
            const baseKey = slotKeyForFrame(frame);
            const evalInput = deriveTemporalViewEvaluationInput(frame, frame.width, frame.height);
            const { state, resetReason } = getOrCreateViewHistory(baseKey, evalInput);
            if (resetReason !== undefined && resetReason !== 'first-frame') {
              invalidateVelSlots(baseKey);
            }
            const c = historyPool.acquire(`${baseKey}:c`, {
              width: frame.width,
              height: frame.height,
              format: hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : hdrFormat,
            });
            const t = historyPool.acquire(`${baseKey}:t`, {
              width: frame.width,
              height: frame.height,
              format: TEXTURE_FORMAT_RGBA16_FLOAT,
              exactLabel: 'standard-scene-temporal',
            });
            const s = historyPool.acquire(`${baseKey}:s`, {
              width: frame.width,
              height: frame.height,
              format: TEXTURE_FORMAT_R16_FLOAT,
            });
            const f = historyPool.acquire(`${baseKey}:f`, {
              width: frame.width,
              height: frame.height,
              format: TEXTURE_FORMAT_RGBA16_FLOAT,
            });
            if (!c.ok || !t.ok || !s.ok || !f.ok) return undefined;
            return {
              c: c.value,
              t: t.value,
              s: s.value,
              f: f.value,
              state,
              evalInput,
              resetReason,
            };
          };
          const velHandles = importTaaVelocityHistoryTargets(
            builder,
            prefix,
            hdrFormat,
            ensureVelSlots,
          );
          if (velHandles === undefined) {
            return ok(undefined);
          }
          const {
            histCRead,
            histCWrite,
            histTRead,
            histTWrite,
            histSRead,
            histSWrite,
            histFRead,
            histFWrite,
          } = velHandles;
          let velBgId = 0;
          let pendingVelState: TemporalViewHistorySnapshot | undefined;
          let pendingVelEval: TemporalViewEvaluationInput | undefined;
          let pendingVelSkip = false;
          const velPassRes = builder.addRasterPass('taa-resolve', {
            reads: [
              srcColor,
              histCRead,
              histTRead,
              histSRead,
              histFRead,
              sceneVelTex,
              depthView,
              ...(sceneCovTex !== undefined ? [sceneCovTex] : []),
              ...(secondaryReactivityTex !== undefined ? [secondaryReactivityTex] : []),
            ],
            colorAttachments: [
              {
                target: histCWrite,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 1],
              },
              {
                target: histTWrite,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, -1, 1],
              },
              {
                target: histSWrite,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 0],
              },
              {
                target: histFWrite,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 0],
              },
            ],
            prepare: (frame, res) => {
              const slots = ensureVelSlots(frame);
              const velSource = sceneVelocityProvider?.() ?? registeredVelSource;
              if (slots === undefined || velSource === undefined) return;
              lastResetReason = slots.resetReason;
              const jNdc = frame.camera.jitterNdc;
              const jUvX = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
              const jUvY = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
              const skipTemporal = frame.camera.skipTemporal === true;
              const valid =
                slots.resetReason === undefined &&
                !skipTemporal &&
                slots.c.historyValid === true &&
                velSource.isHistoryValid()
                  ? 1
                  : 0;
              velParamsU32.fill(0);
              velParamsF32[0] = jUvX;
              velParamsF32[1] = jUvY;
              velParamsU32[2] = valid;
              velParamsU32[3] = temporalFrameIndex >>> 0;
              velParamsU32[4] = hasSecondaryReactivity ? 1 : 0;
              velParamsU32[5] = sceneCovTex !== undefined ? 1 : 0; // hasOutputTemporal
              velParamsU32[6] = 0; // hasSecondaryRows
              velParamsU32[7] = 1; // flickerEnabled
              const dt = frame.deltaSeconds ?? 1 / 60;
              const refreshToCap = dt > 0 ? dt * 60 : 1;
              const flickerPeriod = 2 / Math.max(refreshToCap, 1);
              velParamsF32[8] = 1 - (1 - 0.05) ** flickerPeriod;
              velParamsF32[9] = 1 / Math.max(1e-3, refreshToCap * 10 * (frame.width / 1920));
              const currVp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
              pendingCommitVp.set(currVp, 0);
              pendingVelState = slots.state;
              pendingVelEval = slots.evalInput;
              pendingVelSkip = skipTemporal;
              const paramsSlice = res.writeUniform(velParamsBytes);
              const viewSlice = res.writeUniform(velSource.getVelocityViewBytes());
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, srcColor);
              res.bindTexture(b, 2, histCRead);
              b.bindSampler(3, linearSampler);
              res.bindTexture(b, 4, histTRead);
              b.bindSampler(5, nearestSampler);
              res.bindTexture(b, 6, sceneVelTex);
              b.bindUniformSlice(8, paramsSlice.offset, paramsSlice.length);
              res.bindTexture(b, 9, histSRead);
              if (secondaryReactivityTex !== undefined) {
                res.bindTexture(b, 10, secondaryReactivityTex);
              } else {
                b.bindTexture(10, velRes.black);
              }
              if (sceneCovTex !== undefined) res.bindTexture(b, 11, sceneCovTex);
              else b.bindTexture(11, velRes.black);
              // Binding 12 is `secondaryReactivitySource` sampled directly when `hasSecondaryRows == 0u`.
              if (secondaryReactivityTex !== undefined) {
                res.bindTexture(b, 12, secondaryReactivityTex);
              } else {
                b.bindTexture(12, velRes.black);
              }
              res.bindTexture(b, 13, histFRead);
              res.bindTexture(b, 14, depthView);
              b.bindUniformSlice(15, viewSlice.offset, viewSlice.length);
              velBgId = b.finish();
            },
            encode: (pass) => {
              if (velBgId === 0) return;
              pass.drawFullscreen(velRes.shader, velBgId as BindingSetId);
              if (
                !pendingVelSkip &&
                pendingVelState !== undefined &&
                pendingVelEval !== undefined
              ) {
                commitTemporalViewHistory(pendingVelState, pendingVelEval, pendingCommitVp);
                lastSubmittedViewId = pendingVelEval.viewId;
                temporalFrameIndex += 1;
              }
              if (ownsPool) historyPool.advanceFrame();
            },
          });
          if (!velPassRes.ok) return velPassRes;
          targets.setCurrentColor?.(histCWrite);
          targets.setExtra?.('taaTemporal', histTWrite);
          return ok(undefined);
        }
      }

      let activeSlot: TemporalHistorySlot | undefined;
      const ensureSlot = (
        frame: KernelStandardPipelineFrame,
      ):
        | {
            readonly slot: TemporalHistorySlot;
            readonly state: TemporalViewHistorySnapshot;
            readonly evalInput: TemporalViewEvaluationInput;
            readonly resetReason: TemporalViewResetReason | undefined;
          }
        | undefined => {
        const key = slotKeyForFrame(frame);
        const evalInput = deriveTemporalViewEvaluationInput(frame, frame.width, frame.height);
        const { state, resetReason } = getOrCreateViewHistory(key, evalInput);
        if (resetReason !== undefined && resetReason !== 'first-frame') {
          historyPool.invalidate(key);
        }
        const res = historyPool.acquire(key, {
          width: frame.width,
          height: frame.height,
          format: hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : hdrFormat,
        });
        activeSlot = res.ok ? res.value : undefined;
        return activeSlot === undefined
          ? undefined
          : { slot: activeSlot, state, evalInput, resetReason };
      };

      const histReadRes = builder.importTexture(
        `${prefix}.hist-read`,
        { format: hdrFormat },
        (frame) => ensureSlot(frame)?.slot.read ?? (0 as never),
      );
      if (!histReadRes.ok) return histReadRes;
      const histWriteRes = builder.importTexture(
        `${prefix}.hist-write`,
        { format: hdrFormat },
        (frame) => ensureSlot(frame)?.slot.write ?? (0 as never),
      );
      if (!histWriteRes.ok) return histWriteRes;

      const histRead: KernelGraphTextureHandle = histReadRes.value;
      const histWrite: KernelGraphTextureHandle = histWriteRes.value;

      // Lazily compile MSAA resolve shader ONLY when `depthTex` actually has `sampleCount > 1`.
      const activeResolveShader = isMsaaDepth ? ensureResolveMsaaShader() : resolveShader;
      let bgId = 0;
      let pendingState: TemporalViewHistorySnapshot | undefined;
      let pendingEval: TemporalViewEvaluationInput | undefined;
      let pendingSkip = false;
      const passRes = builder.addRasterPass(`${prefix}.resolve`, {
        reads: [srcColor, histRead, depthView],
        colorAttachments: [
          { target: histWrite, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const acquired = ensureSlot(frame);
          if (acquired === undefined) return;
          const { slot, state: vState, evalInput, resetReason } = acquired;
          lastResetReason = resetReason;
          const currVp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
          kernelMat4Invert(currVp, invCurrVp);
          uboF32.set(invCurrVp, 0);
          const historyValid =
            resetReason === undefined && slot.historyValid === true && vState.hasSubmitted;
          uboF32.set(historyValid ? vState.prevUnjitteredViewProj : currVp, 16);
          const stationary =
            historyValid && matricesMatchTolerance(vState.prevUnjitteredViewProj, currVp)
              ? 1.0
              : 0.0;
          const rawNear = frame.camera.near ?? 0.1;
          const rawFar = frame.camera.far ?? 1000;
          uboF32[32] = blendFactor;
          uboF32[33] = varianceGamma;
          uboF32[34] = historyValid ? 1.0 : 0.0;
          uboF32[35] = stationary;
          uboF32[36] = frame.width > 0 ? 1 / frame.width : 0;
          uboF32[37] = frame.height > 0 ? 1 / frame.height : 0;
          uboF32[38] = rawNear;
          uboF32[39] = Number.isFinite(rawFar) ? rawFar : 0;
          // Stage commit for post-encode execution (never advance prevUnjitteredViewProj before submit).
          pendingCommitVp.set(currVp, 0);
          pendingState = vState;
          pendingEval = evalInput;
          pendingSkip = frame.camera.skipTemporal === true;
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, histRead);
          res.bindTexture(b, 3, depthView);
          b.bindSampler(4, linearSampler);
          bgId = b.finish();
        },
        encode: (pass) => {
          if (bgId === 0) return;
          pass.drawFullscreen(activeResolveShader, bgId as BindingSetId);
          if (!pendingSkip && pendingState !== undefined && pendingEval !== undefined) {
            commitTemporalViewHistory(pendingState, pendingEval, pendingCommitVp);
            lastSubmittedViewId = pendingEval.viewId;
          }
          if (ownsPool) {
            historyPool.advanceFrame();
          }
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(histWrite);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    resetHistory() {
      for (const [k, st] of viewStates) {
        st.hasSubmitted = false;
        historyPool.invalidate(k);
        invalidateVelSlots(k);
      }
      historyPool.invalidate(historyKey);
      lastSubmittedViewId = undefined;
      lastResetReason = 'discontinuity';
      temporalFrameIndex = 0;
    },
    setBlendFactor(alpha) {
      blendFactor = Math.max(0, Math.min(0.96, alpha));
    },
    setSceneVelocityProvider(provider) {
      sceneVelocityProvider = provider;
    },
    getLastResetReason() {
      return lastResetReason;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      assets.destroyShaderProgram(resolveShader);
      if (resolveMsaaShader !== undefined && resolveMsaaShader !== resolveShader) {
        assets.destroyShaderProgram(resolveMsaaShader);
      }
      if (velocityTaaShader !== undefined) assets.destroyShaderProgram(velocityTaaShader);
      if (dummyBlackTex !== undefined) assets.destroyTexture(dummyBlackTex);
      assets.destroySampler(linearSampler);
      assets.destroySampler(nearestSampler);
      if (ownsPool) historyPool.dispose();
    },
  });
}
