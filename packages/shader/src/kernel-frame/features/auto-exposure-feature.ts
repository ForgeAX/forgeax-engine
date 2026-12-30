// GPU 64-bin Histogram Eye-Adaptation Auto-Exposure KernelRenderFeature.
// Consumes `@forgeax/engine-shader` `AUTO_EXPOSURE_METER_WGSL` (1-pass fused compute) and
// `AUTO_EXPOSURE_FRAGMENT_WGSL` (WebGL2 raster fallback with persistent ping-pong UBOs).
// Meters AFTER MotionBlur & CameraPostEffects (sharing `post-scene-color-half`) and publishes
// the 256B-aligned `auto-exposure-candidate` UBO into Grade/Tonemap & TemporalUpscaler.

import { AUTO_EXPOSURE_FRAGMENT_WGSL, AUTO_EXPOSURE_METER_WGSL } from '../../embedded-wgsl.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import type {
  KernelStandardAutoExposureMode,
  KernelStandardPipelineFrame,
} from '../pipeline-types.js';

const GPU_BUFFER_COPY_SRC = 0x04;
const GPU_BUFFER_COPY_DST = 0x08;
const GPU_BUFFER_UNIFORM = 0x40;
const GPU_BUFFER_STORAGE = 0x80;

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export const AUTO_EXPOSURE_STATE_BUFFER_BYTES = 256;
// Atomic compute stores the low and carry words. Raster packs four u32 bins per texel.
const HISTOGRAM_BINS = 64;
const RASTER_HISTOGRAM_WIDTH = HISTOGRAM_BINS / 4;
export const AUTO_EXPOSURE_HISTOGRAM_BYTES = HISTOGRAM_BINS * 2 * Uint32Array.BYTES_PER_ELEMENT;
export const AUTO_EXPOSURE_RASTER_HISTOGRAM_BYTES = HISTOGRAM_BINS * Uint32Array.BYTES_PER_ELEMENT;
export const AUTO_EXPOSURE_PARAMS_BYTES = 48;

/** Standard 18% middle-grey anchor (aligned with `kMiddleGrey = 0.18f`). */
/** Default exposure compensation bias in EV (aligned with default 1.0f). */
import {
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS,
  AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS,
  AUTO_EXPOSURE_MIDDLE_GREY,
} from '../feature-keys.js';

export {
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS,
  AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS,
  AUTO_EXPOSURE_MIDDLE_GREY,
};

const AUTO_EXPOSURE_CANDIDATE_EXTRA_SLOT = 'auto-exposure-candidate';

export { AUTO_EXPOSURE_CANDIDATE_EXTRA_SLOT as AUTO_EXPOSURE_CANDIDATE_EXTRA_KEY };

const POST_SCENE_COLOR_HALF_EXTRA_SLOT = 'post-scene-color-half';

const MIN_COMPUTE_STORAGE_BUFFERS = 2;

export type AutoExposureExecutionPath = 'compute' | 'raster' | 'degraded';

export interface AutoExposureCapabilityWarning {
  readonly code: 'auto-exposure-capability-unavailable';
  readonly capability: 'rgba32float-renderable';
  readonly fallback: 'neutral-candidate';
  readonly message: string;
}

export interface AutoExposureKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly storageBuffersPerShaderStage?: number | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly onWarning?: ((warning: AutoExposureCapabilityWarning) => void) | undefined;
  readonly mode?: KernelStandardAutoExposureMode | undefined;
  readonly compensationEv?: number | undefined;
  readonly minBrightness?: number | undefined;
  readonly maxBrightness?: number | undefined;
  readonly rates?: readonly [number, number] | undefined;
  readonly fallback?: number | undefined;
}

export interface AutoExposureInspection {
  readonly mode: KernelStandardAutoExposureMode;
  readonly actualState: 'manual' | 'preparing' | 'gpu-resident' | 'degraded';
  readonly executionPath: AutoExposureExecutionPath;
  readonly compensationEv: number;
  readonly minBrightness: number;
  readonly maxBrightness: number;
  readonly rates: readonly [number, number];
  readonly historyGeneration: number;
  readonly warning?: AutoExposureCapabilityWarning | undefined;
}

export interface AutoExposureKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** @deprecated Removed in Wave C; shared `post-scene-color-half` is produced upstream. Always `undefined`. */
  readonly halfResFeature?: undefined;
  setParams(params: {
    readonly mode?: KernelStandardAutoExposureMode | undefined;
    readonly compensationEv?: number | undefined;
    readonly minBrightness?: number | undefined;
    readonly maxBrightness?: number | undefined;
    readonly rates?: readonly [number, number] | undefined;
    readonly fallback?: number | undefined;
  }): void;
  setViewport?(width: number, height: number): boolean;
  resetHistory(): void;
  /** Returns the 256B-aligned UBO (`vec4<f32>`) published as `auto-exposure-candidate`. */
  getCandidateBufferId(): BufferId;
  /** Returns the GPU buffer (`vec4<f32>`, `.x = adaptedExposure`, `.y = validFlag`) holding the latest finalized eye adaptation state. */
  getReadStateBuffer(): BufferId;
  inspect(): AutoExposureInspection;
  dispose(): void;
}

interface ResolvedAutoExposureConfig {
  readonly mode: KernelStandardAutoExposureMode;
  readonly compEv: number;
  readonly minBrightness: number;
  readonly maxBrightness: number;
  readonly upRate: number;
  readonly downRate: number;
  readonly fallback: number;
}

interface ComputeAutoExposureResources {
  readonly clearShader: ShaderProgramId;
  readonly histShader: ShaderProgramId;
  readonly histHalfShader: ShaderProgramId;
  readonly hasHistHalfShader: boolean;
  readonly adaptShader: ShaderProgramId;
  readonly histBuf: BufferId;
  readonly paramBuf: BufferId;
  readonly stateBufs: readonly [BufferId, BufferId];
}

interface RasterAutoExposureResources {
  readonly classifyShader: ShaderProgramId;
  readonly classifyHalfShader: ShaderProgramId;
  readonly tileHistShader: ShaderProgramId;
  readonly reduceTilesShader: ShaderProgramId;
  readonly reduceHistShader: ShaderProgramId;
  readonly adaptShader: ShaderProgramId;
  readonly stateBufs: readonly [BufferId, BufferId];
}

interface AutoExposureMutableState {
  viewportW: number;
  viewportH: number;
  parity: 0 | 1;
  pendingFlip: boolean;
  activeCandidateBuf: BufferId;
  generation: number;
  lastViewKey: string;
  pendingViewKey: string;
  hasCommitted: boolean;
  lastMode: KernelStandardAutoExposureMode;
  lastCompEv: number;
  lastMinBrightness: number;
  lastMaxBrightness: number;
  lastRates: readonly [number, number];
  readonly cfg: {
    mode: KernelStandardAutoExposureMode | undefined;
    compensationEv: number | undefined;
    minBrightness: number | undefined;
    maxBrightness: number | undefined;
    rates: readonly [number, number] | undefined;
    fallback: number | undefined;
  };
  readonly meterF32: Float32Array;
  readonly meterBytes: Uint8Array;
}

function makeInitialStateBytes(x: number, y: number, z: number, w: number): Uint8Array {
  const buf = new ArrayBuffer(AUTO_EXPOSURE_STATE_BUFFER_BYTES);
  const f32 = new Float32Array(buf, 0, 4);
  f32[0] = x;
  f32[1] = y;
  f32[2] = z;
  f32[3] = w;
  return new Uint8Array(buf);
}

function createStatePair(
  assets: KernelOwnedAssetApi,
  name: string,
  usage: number,
  initialFallback: number,
): Result<readonly [BufferId, BufferId], KernelError> {
  const initBytes = makeInitialStateBytes(initialFallback, 0.0, 0.0, 0.0);
  const a = assets.createBuffer(
    { size: AUTO_EXPOSURE_STATE_BUFFER_BYTES, usage, label: `${name}.state-a` },
    initBytes,
  );
  if (!a.ok) return a;
  const b = assets.createBuffer(
    { size: AUTO_EXPOSURE_STATE_BUFFER_BYTES, usage, label: `${name}.state-b` },
    initBytes,
  );
  if (!b.ok) {
    assets.destroyBuffer(a.value);
    return b;
  }
  return ok([a.value, b.value] as const);
}

function allocateComputeResources(
  assets: KernelOwnedAssetApi,
  name: string,
  initialFallback: number,
): Result<ComputeAutoExposureResources, KernelError> {
  const shaders: ShaderProgramId[] = [];
  const destroyShaders = () => {
    for (const id of shaders) assets.destroyShaderProgram(id);
  };
  const regCompute = (entry: string, suffix: string): Result<ShaderProgramId, KernelError> => {
    const res = assets.registerShaderProgram({
      code: AUTO_EXPOSURE_METER_WGSL,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      label: `${name}.${suffix}`,
    });
    if (res.ok) shaders.push(res.value);
    return res;
  };
  const clearRes = regCompute('auto_exposure_clear', 'clear');
  if (!clearRes.ok) return clearRes;
  const histRes = regCompute('auto_exposure_histogram', 'histogram');
  if (!histRes.ok) {
    destroyShaders();
    return histRes;
  }
  const histHalfRes = regCompute('auto_exposure_histogram_half', 'histogram-half');
  const adaptRes = regCompute('auto_exposure_adapt', 'adapt');
  if (!adaptRes.ok) {
    destroyShaders();
    return adaptRes;
  }

  const storageUsage = GPU_BUFFER_STORAGE | GPU_BUFFER_COPY_DST | GPU_BUFFER_COPY_SRC;
  const histBufRes = assets.createBuffer(
    { size: AUTO_EXPOSURE_HISTOGRAM_BYTES, usage: storageUsage, label: `${name}.histogram` },
    new Uint8Array(AUTO_EXPOSURE_HISTOGRAM_BYTES),
  );
  if (!histBufRes.ok) {
    destroyShaders();
    return histBufRes;
  }
  const paramBufRes = assets.createBuffer(
    {
      size: AUTO_EXPOSURE_PARAMS_BYTES,
      usage: GPU_BUFFER_STORAGE | GPU_BUFFER_COPY_DST,
      label: `${name}.params`,
    },
    new Uint8Array(AUTO_EXPOSURE_PARAMS_BYTES),
  );
  if (!paramBufRes.ok) {
    assets.destroyBuffer(histBufRes.value);
    destroyShaders();
    return paramBufRes;
  }
  const statePair = createStatePair(
    assets,
    name,
    storageUsage | GPU_BUFFER_UNIFORM,
    initialFallback,
  );
  if (!statePair.ok) {
    assets.destroyBuffer(histBufRes.value);
    assets.destroyBuffer(paramBufRes.value);
    destroyShaders();
    return statePair;
  }
  return ok({
    clearShader: clearRes.value,
    histShader: histRes.value,
    hasHistHalfShader: histHalfRes.ok,
    histHalfShader: histHalfRes.ok ? histHalfRes.value : histRes.value,
    adaptShader: adaptRes.value,
    histBuf: histBufRes.value,
    paramBuf: paramBufRes.value,
    stateBufs: statePair.value,
  });
}

function allocateRasterResources(
  assets: KernelOwnedAssetApi,
  name: string,
  initialFallback: number,
): Result<RasterAutoExposureResources, KernelError> {
  const shaders: ShaderProgramId[] = [];
  const destroyShaders = () => {
    for (const id of shaders) assets.destroyShaderProgram(id);
  };
  const regRaster = (
    entry: string,
    format: GPUTextureFormat,
  ): Result<ShaderProgramId, KernelError> => {
    const res = assets.registerShaderProgram({
      code: AUTO_EXPOSURE_FRAGMENT_WGSL,
      vertexEntryPoint: 'auto_exposure_fullscreen',
      fragmentEntryPoint: entry,
      layoutFamilyId: 0,
      colorFormats: [format],
      label: `${name}.${entry}`,
    });
    if (res.ok) shaders.push(res.value);
    return res;
  };
  const entries: readonly (readonly [string, GPUTextureFormat])[] = [
    ['auto_exposure_classify', 'rgba32uint'],
    ['auto_exposure_classify_half', 'rgba32uint'],
    ['auto_exposure_tile_histogram', 'rgba32uint'],
    ['auto_exposure_reduce_tiles', 'rgba32uint'],
    ['auto_exposure_reduce_histogram', 'rgba32uint'],
    ['auto_exposure_adapt_fragment', 'rgba32float'],
  ];
  const ids: ShaderProgramId[] = [];
  for (const [entry, format] of entries) {
    const res = regRaster(entry, format);
    if (!res.ok) {
      destroyShaders();
      return res;
    }
    ids.push(res.value);
  }
  // WebGL2-legal persistent UBO ping-pong buffers (strictly NO STORAGE flag).
  const uboUsage = GPU_BUFFER_UNIFORM | GPU_BUFFER_COPY_SRC | GPU_BUFFER_COPY_DST;
  const statePair = createStatePair(assets, name, uboUsage, initialFallback);
  if (!statePair.ok) {
    destroyShaders();
    return statePair;
  }
  return ok({
    classifyShader: ids[0] as ShaderProgramId,
    classifyHalfShader: ids[1] as ShaderProgramId,
    tileHistShader: ids[2] as ShaderProgramId,
    reduceTilesShader: ids[3] as ShaderProgramId,
    reduceHistShader: ids[4] as ShaderProgramId,
    adaptShader: ids[5] as ShaderProgramId,
    stateBufs: statePair.value,
  });
}

function resolveAutoConfig(
  cfg: AutoExposureMutableState['cfg'],
  frame: KernelStandardPipelineFrame,
): ResolvedAutoExposureConfig {
  const camAe = frame.camera.autoExposure;
  const mode: KernelStandardAutoExposureMode = cfg.mode ?? camAe?.mode ?? 'manual';
  const defaultCompEv = mode === 'auto' ? AUTO_EXPOSURE_DEFAULT_BIAS_EV : 0;
  const minBrightness =
    cfg.minBrightness ?? camAe?.minBrightness ?? AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS;
  const maxBrightness =
    cfg.maxBrightness ?? camAe?.maxBrightness ?? AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS;
  const fallback = cfg.fallback ?? camAe?.fallback ?? 1;
  const rates = cfg.rates ?? camAe?.rates ?? [3, 1];
  return {
    mode,
    compEv: cfg.compensationEv ?? camAe?.compensationEv ?? defaultCompEv,
    minBrightness,
    maxBrightness,
    upRate: rates[0],
    downRate: rates[1],
    fallback: Number.isFinite(fallback) && fallback > 0 ? fallback : 1,
  };
}

function writeMeterUniforms(
  state: AutoExposureMutableState,
  frame: KernelStandardPipelineFrame,
  resolved: ResolvedAutoExposureConfig,
): void {
  const viewKey = `${frame.camera.viewHistoryKey ?? 'default'}:${frame.camera.historyVersion ?? 0}:${frame.width}x${frame.height}:${resolved.fallback}`;
  state.pendingViewKey = viewKey;
  const f = state.meterF32;
  f[0] = resolved.compEv;
  f[1] = resolved.minBrightness;
  f[2] = resolved.maxBrightness;
  f[3] = resolved.upRate;
  f[4] = resolved.downRate;
  f[5] = Math.max(0, frame.deltaSeconds ?? 1 / 60);
  f[6] = resolved.fallback;
  f[7] = state.generation + Number(viewKey !== state.lastViewKey);
  f[8] = 1;
  f[9] =
    frame.oneOverPreExposure !== undefined &&
    Number.isFinite(frame.oneOverPreExposure) &&
    frame.oneOverPreExposure > 0
      ? frame.oneOverPreExposure
      : 1.0;
  f[10] = frame.camera.skipTemporal === true ? 1 : 0;
  f[11] = 0;
}

function recordResolvedInspection(
  state: AutoExposureMutableState,
  resolved: ResolvedAutoExposureConfig,
): void {
  state.lastMode = resolved.mode;
  state.lastCompEv = resolved.compEv;
  state.lastMinBrightness = resolved.minBrightness;
  state.lastMaxBrightness = resolved.maxBrightness;
  state.lastRates = [resolved.upRate, resolved.downRate];
}

function importStateHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  state: AutoExposureMutableState,
  stateBufs: readonly [BufferId, BufferId],
  neutralBuf: BufferId,
): Result<
  {
    readonly stateReadHandle: KernelGraphBufferHandle;
    readonly stateWriteHandle: KernelGraphBufferHandle;
  },
  KernelError
> {
  const readRes = builder.importBuffer(`${name}.state-read`, () => {
    return stateBufs[state.parity];
  });
  if (!readRes.ok) return readRes;
  const writeRes = builder.importBuffer(`${name}.state-write`, (frame) => {
    const isAuto = resolveAutoConfig(state.cfg, frame).mode !== 'manual';
    return isAuto ? stateBufs[state.parity === 0 ? 1 : 0] : neutralBuf;
  });
  if (!writeRes.ok) return writeRes;
  return ok({ stateReadHandle: readRes.value, stateWriteHandle: writeRes.value });
}

function computeRasterReductionRows(
  viewportW: number,
  viewportH: number,
): {
  readonly sampleW: number;
  readonly sampleH: number;
  readonly rows: readonly number[];
} {
  const sampleW = Math.max(1, Math.ceil(viewportW / 4));
  const sampleH = Math.max(1, Math.ceil(viewportH / 4));
  const tileCount = Math.max(1, Math.ceil(sampleW / 16) * Math.ceil(sampleH / 16));
  const rows: number[] = [tileCount];
  while ((rows[rows.length - 1] ?? 0) > 1) {
    rows.push(Math.max(1, Math.ceil((rows[rows.length - 1] ?? 1) / 16)));
  }
  return { sampleW, sampleH, rows };
}

function installComputePath(
  assets: KernelOwnedAssetApi,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  passPrefix: string,
  state: AutoExposureMutableState,
  compute: ComputeAutoExposureResources,
  neutralBuf: BufferId,
  resolveCandidateId: () => BufferId,
): Result<void, KernelError> {
  const srcColor = targets.currentColor ?? targets.sceneColor;
  const halfColor = targets.extras?.[POST_SCENE_COLOR_HALF_EXTRA_SLOT];
  const textureReads =
    halfColor !== undefined && halfColor !== srcColor ? [halfColor, srcColor] : [srcColor];

  const histBufHandleRes = builder.importBuffer(`${name}.hist-buf`, () => compute.histBuf);
  if (!histBufHandleRes.ok) return histBufHandleRes;
  const stateHandles = importStateHandles(builder, name, state, compute.stateBufs, neutralBuf);
  if (!stateHandles.ok) return stateHandles;
  const { stateReadHandle, stateWriteHandle } = stateHandles.value;

  let clearBg: BindingSetId | 0 = 0;
  let histBg: BindingSetId | 0 = 0;
  let adaptBg: BindingSetId | 0 = 0;
  let isAutoThisFrame = false;
  let useHalfThisFrame = false;

  const meterPassName = `${passPrefix}meter`;
  const meterPass = builder.addComputePass(meterPassName, {
    textureReads,
    bufferReads: [stateReadHandle],
    bufferWrites: [histBufHandleRes.value, stateWriteHandle],
    prepare(frame, res) {
      const resolved = resolveAutoConfig(state.cfg, frame);
      recordResolvedInspection(state, resolved);
      isAutoThisFrame = resolved.mode !== 'manual';
      if (!isAutoThisFrame) {
        clearBg = 0;
        histBg = 0;
        adaptBg = 0;
        state.activeCandidateBuf = neutralBuf;
        return;
      }
      writeMeterUniforms(state, frame, resolved);
      useHalfThisFrame = halfColor !== undefined && compute.hasHistHalfShader;
      const activeSource = useHalfThisFrame && halfColor !== undefined ? halfColor : srcColor;
      assets.writeBuffer(compute.paramBuf, 0, state.meterBytes);

      const readState = compute.stateBufs[state.parity];
      const writeState = compute.stateBufs[state.parity === 0 ? 1 : 0];
      state.activeCandidateBuf = writeState;
      state.pendingFlip = true;

      clearBg = res.beginBindingSet().bindBuffer(1, compute.histBuf).finish();

      const hb = res.beginBindingSet();
      res.bindTexture(hb, 0, activeSource);
      hb.bindBuffer(1, compute.histBuf);
      hb.bindBuffer(4, compute.paramBuf);
      histBg = hb.finish();

      adaptBg = res
        .beginBindingSet()
        .bindBuffer(1, compute.histBuf)
        .bindBuffer(2, readState)
        .bindBuffer(3, writeState)
        .bindBuffer(4, compute.paramBuf)
        .finish();
    },
    encode(pass, frame) {
      if (!isAutoThisFrame || clearBg === 0 || histBg === 0 || adaptBg === 0) return;
      pass.dispatch(compute.clearShader, clearBg, 0, 0, 1, 1, 1);
      pass.dispatch(
        useHalfThisFrame ? compute.histHalfShader : compute.histShader,
        histBg,
        0,
        0,
        // 16x16 lanes, each owning 2x2 half-res samples (4x4 source pixels).
        Math.ceil(frame.width / 64),
        Math.ceil(frame.height / 64),
        1,
      );
      pass.dispatch(compute.adaptShader, adaptBg, 0, 0, 1, 1, 1);
    },
  });
  if (!meterPass.ok) return meterPass;

  targets.setExtraBuffer?.(
    AUTO_EXPOSURE_CANDIDATE_EXTRA_SLOT,
    stateWriteHandle,
    resolveCandidateId,
  );
  return ok(undefined);
}

function installRasterReductionPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  passPrefix: string,
  raster: RasterAutoExposureResources,
  classifiedTex: KernelGraphTextureHandle,
  rows: readonly number[],
  getActiveState: () => {
    readonly isAuto: boolean;
    readonly paramSlice: { readonly offset: number; readonly length: number };
  },
): Result<KernelGraphTextureHandle, KernelError> {
  let prevHistTex: KernelGraphTextureHandle = classifiedTex;
  for (let level = 0; level < rows.length; level++) {
    const rowCount = rows[level] ?? 1;
    const levelTexRes = builder.createTexture(`${name}.hist-l${level}`, {
      format: 'rgba32uint',
      width: RASTER_HISTOGRAM_WIDTH,
      height: rowCount,
    });
    if (!levelTexRes.ok) return levelTexRes;
    const srcTex = prevHistTex;
    const dstTex = levelTexRes.value;
    const shader =
      level === 0
        ? raster.tileHistShader
        : level === 1
          ? raster.reduceTilesShader
          : raster.reduceHistShader;
    const srcSlot = level === 0 ? 1 : 2;
    const passName = level === 0 ? `${passPrefix}histogram` : `${passPrefix}reduce-${level}`;
    let levelBg: BindingSetId | 0 = 0;
    const levelPass = builder.addRasterPass(passName, {
      reads: [srcTex],
      colorAttachments: [
        { target: dstTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const cur = getActiveState();
        if (!cur.isAuto) {
          levelBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        res.bindTexture(b, srcSlot, srcTex);
        levelBg = b.finish();
      },
      encode(pass) {
        if (!getActiveState().isAuto || levelBg === 0) return;
        pass.setViewport(0, 0, RASTER_HISTOGRAM_WIDTH, rowCount, 0, 1);
        pass.setScissor(0, 0, RASTER_HISTOGRAM_WIDTH, rowCount);
        pass.drawFullscreen(shader, levelBg);
      },
    });
    if (!levelPass.ok) return levelPass;
    prevHistTex = dstTex;
  }
  return ok(prevHistTex);
}

function installRasterPath(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  passPrefix: string,
  state: AutoExposureMutableState,
  raster: RasterAutoExposureResources,
  neutralBuf: BufferId,
  resolveCandidateId: () => BufferId,
): Result<void, KernelError> {
  const srcColor = targets.currentColor ?? targets.sceneColor;
  const halfColor = targets.extras?.[POST_SCENE_COLOR_HALF_EXTRA_SLOT];
  const classifyReads =
    halfColor !== undefined && halfColor !== srcColor ? [halfColor, srcColor] : [srcColor];

  const { sampleW, sampleH, rows } = computeRasterReductionRows(state.viewportW, state.viewportH);
  const classifiedRes = builder.createTexture(`${name}.classified`, {
    format: 'rgba32uint',
    width: sampleW,
    height: sampleH,
  });
  if (!classifiedRes.ok) return classifiedRes;

  const adaptedRes = builder.createTexture(`${name}.adapted`, {
    format: 'rgba32float',
    width: 1,
    height: 1,
    usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING,
  });
  if (!adaptedRes.ok) return adaptedRes;

  const stateHandles = importStateHandles(builder, name, state, raster.stateBufs, neutralBuf);
  if (!stateHandles.ok) return stateHandles;
  const { stateReadHandle, stateWriteHandle } = stateHandles.value;

  let isAutoThisFrame = false;
  let useHalfThisFrame = false;
  let classifyBg: BindingSetId | 0 = 0;
  let paramSlice = { offset: 0, length: 0 };

  const classifyPass = builder.addRasterPass(`${passPrefix}classify`, {
    reads: classifyReads,
    colorAttachments: [
      { target: classifiedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(frame, res) {
      const resolved = resolveAutoConfig(state.cfg, frame);
      recordResolvedInspection(state, resolved);
      isAutoThisFrame = resolved.mode !== 'manual';
      if (!isAutoThisFrame) {
        classifyBg = 0;
        state.activeCandidateBuf = neutralBuf;
        return;
      }
      writeMeterUniforms(state, frame, resolved);
      useHalfThisFrame = halfColor !== undefined;
      const activeSource = useHalfThisFrame && halfColor !== undefined ? halfColor : srcColor;
      paramSlice = res.writeUniform(state.meterBytes);

      state.activeCandidateBuf = raster.stateBufs[state.parity === 0 ? 1 : 0];
      state.pendingFlip = true;

      const b = res.beginBindingSet();
      res.bindTexture(b, 0, activeSource);
      b.bindUniformSlice(4, paramSlice.offset, paramSlice.length);
      classifyBg = b.finish();
    },
    encode(pass) {
      if (!isAutoThisFrame || classifyBg === 0) return;
      pass.setViewport(0, 0, sampleW, sampleH, 0, 1);
      pass.setScissor(0, 0, sampleW, sampleH);
      pass.drawFullscreen(
        useHalfThisFrame ? raster.classifyHalfShader : raster.classifyShader,
        classifyBg,
      );
    },
  });
  if (!classifyPass.ok) return classifyPass;

  const finalHistRes = installRasterReductionPasses(
    builder,
    name,
    passPrefix,
    raster,
    classifiedRes.value,
    rows,
    () => ({ isAuto: isAutoThisFrame, paramSlice }),
  );
  if (!finalHistRes.ok) return finalHistRes;

  let adaptBg: BindingSetId | 0 = 0;
  const adaptPass = builder.addRasterPass(`${passPrefix}adapt-raster`, {
    reads: [finalHistRes.value],
    bufferReads: [stateReadHandle],
    colorAttachments: [
      { target: adaptedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      if (!isAutoThisFrame) {
        adaptBg = 0;
        return;
      }
      // Bind persistent GPU UBO `stateBufs[readParity]` directly so previous frame's
      // adapted exposure & validFlag == 1.0 are preserved without CPU clobbering.
      const readState = raster.stateBufs[state.parity];
      const b = res.beginBindingSet();
      res.bindTexture(b, 2, finalHistRes.value);
      b.bindBuffer(3, readState, 0);
      b.bindUniformSlice(4, paramSlice.offset, paramSlice.length);
      adaptBg = b.finish();
    },
    encode(pass) {
      if (!isAutoThisFrame || adaptBg === 0) return;
      pass.setViewport(0, 0, 1, 1, 0, 1);
      pass.setScissor(0, 0, 1, 1);
      pass.drawFullscreen(raster.adaptShader, adaptBg);
    },
  });
  if (!adaptPass.ok) return adaptPass;

  if (builder.addCopyTextureToBufferPass !== undefined) {
    const publishPass = builder.addCopyTextureToBufferPass(`${passPrefix}publish-candidate`, {
      source: adaptedRes.value,
      destination: stateWriteHandle,
      width: 1,
      height: 1,
      bytesPerRow: AUTO_EXPOSURE_STATE_BUFFER_BYTES,
      when: (frame) => resolveAutoConfig(state.cfg, frame).mode !== 'manual',
    });
    if (!publishPass.ok) return publishPass;
  }

  targets.setExtraBuffer?.(
    AUTO_EXPOSURE_CANDIDATE_EXTRA_SLOT,
    stateWriteHandle,
    resolveCandidateId,
  );
  return ok(undefined);
}

function disposeAutoExposureResources(
  assets: KernelOwnedAssetApi,
  compute: ComputeAutoExposureResources | undefined,
  raster: RasterAutoExposureResources | undefined,
  neutralBuf: BufferId,
): void {
  assets.destroyBuffer(neutralBuf);
  if (compute !== undefined) {
    assets.destroyShaderProgram(compute.clearShader);
    assets.destroyShaderProgram(compute.histShader);
    if (compute.hasHistHalfShader) assets.destroyShaderProgram(compute.histHalfShader);
    assets.destroyShaderProgram(compute.adaptShader);
    assets.destroyBuffer(compute.histBuf);
    assets.destroyBuffer(compute.paramBuf);
    assets.destroyBuffer(compute.stateBufs[0]);
    assets.destroyBuffer(compute.stateBufs[1]);
  }
  if (raster !== undefined) {
    assets.destroyShaderProgram(raster.classifyShader);
    assets.destroyShaderProgram(raster.classifyHalfShader);
    assets.destroyShaderProgram(raster.tileHistShader);
    assets.destroyShaderProgram(raster.reduceTilesShader);
    assets.destroyShaderProgram(raster.reduceHistShader);
    assets.destroyShaderProgram(raster.adaptShader);
    assets.destroyBuffer(raster.stateBufs[0]);
    assets.destroyBuffer(raster.stateBufs[1]);
  }
}

function resolveAutoExposureExecutionPath(
  options: AutoExposureKernelFeatureOptions,
): AutoExposureExecutionPath {
  const useCompute =
    options.supportsCompute !== false &&
    (options.storageBuffersPerShaderStage ?? 8) >= MIN_COMPUTE_STORAGE_BUFFERS;
  const rgba32floatRenderable = options.rgba32floatRenderable !== false;
  return useCompute ? 'compute' : rgba32floatRenderable ? 'raster' : 'degraded';
}

export function createAutoExposureKernelFeature(
  assets: KernelOwnedAssetApi,
  options: AutoExposureKernelFeatureOptions = {},
): Result<AutoExposureKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.auto-exposure';
  const passPrefix = name === 'kernel.auto-exposure' ? 'auto-exposure-' : `${name}.`;
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-motion-blur';
  const executionPath = resolveAutoExposureExecutionPath(options);
  const initialFallback =
    options.fallback !== undefined && Number.isFinite(options.fallback) && options.fallback > 0
      ? options.fallback
      : 1;

  const neutralBufRes = assets.createBuffer(
    {
      size: AUTO_EXPOSURE_STATE_BUFFER_BYTES,
      usage: GPU_BUFFER_UNIFORM | GPU_BUFFER_COPY_SRC | GPU_BUFFER_COPY_DST,
      label: `${name}.neutral-candidate`,
    },
    makeInitialStateBytes(1.0, 0.0, 0.18, 0.0),
  );
  if (!neutralBufRes.ok) return neutralBufRes;
  const neutralBuf = neutralBufRes.value;

  let compute: ComputeAutoExposureResources | undefined;
  let raster: RasterAutoExposureResources | undefined;
  let warning: AutoExposureCapabilityWarning | undefined;

  if (executionPath === 'compute') {
    const res = allocateComputeResources(assets, name, initialFallback);
    if (!res.ok) {
      assets.destroyBuffer(neutralBuf);
      return res;
    }
    compute = res.value;
  } else if (executionPath === 'raster') {
    const res = allocateRasterResources(assets, name, initialFallback);
    if (!res.ok) {
      assets.destroyBuffer(neutralBuf);
      return res;
    }
    raster = res.value;
  } else {
    warning = {
      code: 'auto-exposure-capability-unavailable',
      capability: 'rgba32float-renderable',
      fallback: 'neutral-candidate',
      message:
        'WebGL2 auto-exposure requires rgba32float renderable targets; publishing neutral candidate [1.0, 0.0, 0.18, 0.0].',
    };
    options.onWarning?.(warning);
  }

  const meterF32 = new Float32Array(12);
  const state: AutoExposureMutableState = {
    viewportW: 64,
    viewportH: 64,
    parity: 0,
    pendingFlip: false,
    activeCandidateBuf: 0 as BufferId,
    generation: 1,
    lastViewKey: '',
    pendingViewKey: '',
    hasCommitted: false,
    lastMode: options.mode ?? 'manual',
    lastCompEv:
      options.compensationEv ?? (options.mode === 'auto' ? AUTO_EXPOSURE_DEFAULT_BIAS_EV : 0),
    lastMinBrightness: options.minBrightness ?? AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS,
    lastMaxBrightness: options.maxBrightness ?? AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS,
    lastRates: options.rates ?? [3, 1],
    cfg: {
      mode: options.mode,
      compensationEv: options.compensationEv,
      minBrightness: options.minBrightness,
      maxBrightness: options.maxBrightness,
      rates: options.rates,
      fallback: options.fallback,
    },
    meterF32,
    meterBytes: new Uint8Array(meterF32.buffer),
  };

  const stateBufs = compute?.stateBufs ?? raster?.stateBufs;
  const getCandidateBufferId = (): BufferId => {
    if (executionPath === 'degraded') return neutralBuf;
    return state.activeCandidateBuf !== 0 ? state.activeCandidateBuf : neutralBuf;
  };
  const getReadStateBuffer = (): BufferId => {
    if (executionPath === 'degraded' || stateBufs === undefined) return neutralBuf;
    return state.activeCandidateBuf !== 0 ? state.activeCandidateBuf : stateBufs[state.parity];
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: [
      'kernel.gtao',
      'kernel.ssgi',
      'kernel.taa',
      'kernel.temporalUpscaler',
      'kernel.camera-post-effects',
      'kernel.post-scene-color-half',
    ],
    // Resource resolution can run several times while recording one frame. Only
    // an accepted submission makes its candidate available as adaptation history.
    onFrameSubmitted() {
      if (!state.pendingFlip) return;
      state.parity = state.parity === 0 ? 1 : 0;
      state.pendingFlip = false;
      state.hasCommitted = true;
      if (state.lastViewKey !== state.pendingViewKey) {
        state.lastViewKey = state.pendingViewKey;
        state.generation += 1;
      }
    },
    onFrameDiscarded() {
      if (!state.pendingFlip) return;
      state.pendingFlip = false;
      state.activeCandidateBuf =
        state.hasCommitted && stateBufs !== undefined ? stateBufs[state.parity] : neutralBuf;
    },
    autoExposureSource: {
      getReadStateBuffer,
      getMode: (cameraAutoMode?: string): string => state.cfg.mode ?? cameraAutoMode ?? 'manual',
    },
    install(builder, targets) {
      if (compute !== undefined) {
        return installComputePath(
          assets,
          builder,
          targets,
          name,
          passPrefix,
          state,
          compute,
          neutralBuf,
          getCandidateBufferId,
        );
      }
      if (raster !== undefined) {
        return installRasterPath(
          builder,
          targets,
          name,
          passPrefix,
          state,
          raster,
          neutralBuf,
          getCandidateBufferId,
        );
      }
      const neutralHandleRes = builder.importBuffer(`${name}.neutral`, () => neutralBuf);
      if (!neutralHandleRes.ok) return neutralHandleRes;
      targets.setExtraBuffer?.(
        AUTO_EXPOSURE_CANDIDATE_EXTRA_SLOT,
        neutralHandleRes.value,
        getCandidateBufferId,
      );
      return ok(undefined);
    },
  };

  return ok({
    feature,
    setParams(params): void {
      if (params.mode !== undefined) state.cfg.mode = params.mode;
      if (params.compensationEv !== undefined) state.cfg.compensationEv = params.compensationEv;
      if (params.minBrightness !== undefined) state.cfg.minBrightness = params.minBrightness;
      if (params.maxBrightness !== undefined) state.cfg.maxBrightness = params.maxBrightness;
      if (params.rates !== undefined) state.cfg.rates = params.rates;
      if (params.fallback !== undefined) state.cfg.fallback = params.fallback;
    },
    setViewport(width: number, height: number): boolean {
      const w = Math.max(1, Math.trunc(width));
      const h = Math.max(1, Math.trunc(height));
      if (w === state.viewportW && h === state.viewportH) return false;
      const prevSampleW = Math.max(1, Math.ceil(state.viewportW / 4));
      const prevSampleH = Math.max(1, Math.ceil(state.viewportH / 4));
      state.viewportW = w;
      state.viewportH = h;
      if (executionPath !== 'raster') return false;
      return (
        Math.max(1, Math.ceil(w / 4)) !== prevSampleW ||
        Math.max(1, Math.ceil(h / 4)) !== prevSampleH
      );
    },
    resetHistory(): void {
      state.generation += 1;
      state.hasCommitted = false;
      state.pendingFlip = false;
      state.activeCandidateBuf = 0 as BufferId;
    },
    getCandidateBufferId,
    getReadStateBuffer,
    inspect(): AutoExposureInspection {
      const actualState =
        executionPath === 'degraded'
          ? 'degraded'
          : state.lastMode === 'manual'
            ? 'manual'
            : state.hasCommitted
              ? 'gpu-resident'
              : 'preparing';
      return {
        mode: state.lastMode,
        actualState,
        executionPath,
        compensationEv: state.lastCompEv,
        minBrightness: state.lastMinBrightness,
        maxBrightness: state.lastMaxBrightness,
        rates: state.lastRates,
        historyGeneration: state.generation,
        ...(warning !== undefined ? { warning } : {}),
      };
    },
    dispose(): void {
      disposeAutoExposureResources(assets, compute, raster, neutralBuf);
    },
  });
}
