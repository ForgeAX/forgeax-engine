import { buildTaaResolveWgsl } from '../../kernel/features-wgsl/taa.js';
import { getRegisteredSceneVelocitySource } from './scene-velocity-feature';
// Temporal Anti-Aliasing (TAA) KernelRenderFeature on KernelRenderGraph:
//   - Halton(2, 3) sub-pixel jitter sequence helper for camera projection jitter
//   - Reprojection via `prevViewProj * invCurrViewProj` using scene depth
//   - 3x3 YCoCg variance clipping neighborhood clamp + Reinhard luminance-weighted temporal resolve
//   - Managed double-buffered RGBA16F history via `TemporalHistoryPool`
// Executes identically across Dawn WebGPU and Native Rust wgpu (Metal/DX12/Vulkan).

import { TAA_SCENE_VELOCITY_KERNEL_WGSL } from '../../scene-velocity-source.js';
import type {
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../kernel-interfaces.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../kernel-primitives.js';
import { kernelMat4Invert, projectionFar } from '../math.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../temporal-history.js';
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
    far: projectionFar(cam) ?? 1000,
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
export function linearizeTaaReverseZDepth(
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
function resolveTaaPreExposureCorrection(corr: number | undefined): number {
  return corr !== undefined && Number.isFinite(corr) && corr > 0 ? corr : 1.0;
}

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

  const uboF32 = new Float32Array(44); // inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4) + pre_exposure(4)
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
    after: ['kernel.gtao', 'kernel.ssgi'],
    before: ['kernel.auto-exposure.half', 'kernel.auto-exposure', 'kernel.camera-post-effects'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const { depthTex, isMsaaDepth } = resolveTaaDepthSource(builder, targets);
      if (depthTex === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(depthTex, { aspect: 'depth-only' });
      const postOpaqueDepthView =
        targets.sceneDepth !== undefined &&
        targets.sceneDepth !== depthTex &&
        readDepthTextureSampleCount(builder, targets.sceneDepth, undefined, targets) === 1
          ? builder.view(targets.sceneDepth, { aspect: 'depth-only' })
          : depthView;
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
              ...(postOpaqueDepthView !== depthView ? [postOpaqueDepthView] : []),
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
              velParamsF32[10] = resolveTaaPreExposureCorrection(
                frame.prevSceneColorPreExposureCorrection,
              );
              velParamsF32[11] = Math.max(
                0.05,
                Math.min(0.85, frame.camera.postOpaqueReactivity ?? 0.05),
              );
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
              res.bindTexture(b, 16, postOpaqueDepthView);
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
          const rawFar = projectionFar(frame.camera) ?? 1000;
          uboF32[32] = blendFactor;
          uboF32[33] = varianceGamma;
          uboF32[34] = historyValid ? 1.0 : 0.0;
          uboF32[35] = stationary;
          uboF32[36] = frame.width > 0 ? 1 / frame.width : 0;
          uboF32[37] = frame.height > 0 ? 1 / frame.height : 0;
          uboF32[38] = rawNear;
          uboF32[39] = Number.isFinite(rawFar) ? rawFar : 0;
          uboF32[40] =
            frame.prevSceneColorPreExposureCorrection !== undefined &&
            Number.isFinite(frame.prevSceneColorPreExposureCorrection) &&
            frame.prevSceneColorPreExposureCorrection > 0
              ? frame.prevSceneColorPreExposureCorrection
              : 1.0;
          uboF32[41] = 0;
          uboF32[42] = 0;
          uboF32[43] = 0;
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
