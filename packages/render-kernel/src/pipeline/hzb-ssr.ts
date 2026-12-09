// Authoritative HZB Screen-Space Reflections (SSR) on KernelRenderGraph.
// Consumes the single-authority WGSL stages from `@forgeax/engine-shader`
// (`ssr-ray.wgsl`, `ssr-trace.wgsl`, `ssr-temporal.wgsl`, `ssr-compose.wgsl`, `ssr-forward.wgsl`),
// traces against the shared per-view HZB Depth Pyramid, preserves previous-frame scene color
// history & temporal reprojection via `TemporalHistoryPool` (hooked into `trimPoolTextures()` /
// disposal), filters rough reflections through a confidence-premultiplied mip pyramid, and
// executes with zero per-frame JS allocations.

import {
  KERNEL_SSR_VIEW_UBO_BYTES,
  SSR_COMPOSE_WGSL,
  SSR_FORWARD_HZB_MSAA_WGSL,
  SSR_FORWARD_HZB_WGSL,
  SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
  SSR_REFLECTION_MIP_COMPUTE_WGSL,
  SSR_TEMPORAL_COMPUTE_WGSL,
  SSR_TRACE_COMPUTE_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, TEXTURE_FORMAT_RGBA16_FLOAT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import {
  addKernelDepthPyramidPasses,
  createKernelDepthPyramidShaders,
  extractProjectionNearFar,
  type KernelDepthPyramidGraphOutput,
} from './depth-pyramid.js';
import { kernelMat4Invert } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

const SSR_HISTORY_STORAGE_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING;
const SSR_COLOR_HISTORY_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;

const SSR_TEMPORAL_PARAMS_BYTES = 32; // 8 words: historyValid(u32), maxWeight, depthThresh, normalThresh, currJitter(2), prevJitter(2)
const SSR_REFLECTION_MAX_MIPS = 4;

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export interface KernelDeferredSsrShaders {
  readonly hitColorDownsample: ShaderProgramId;
  readonly traceCompute: ShaderProgramId;
  readonly temporalCompute: ShaderProgramId;
  readonly reflectionMipCompute: ShaderProgramId;
  readonly composeAdditive: ShaderProgramId;
}

/** Registers the authoritative deferred HZB SSR shader programs from `@forgeax/engine-shader`. */
export function createKernelDeferredSsrShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  supportsCompute: boolean,
): Result<KernelDeferredSsrShaders, KernelError> {
  const zero = 0 as ShaderProgramId;
  if (!supportsCompute) {
    return ok({
      hitColorDownsample: zero,
      traceCompute: zero,
      temporalCompute: zero,
      reflectionMipCompute: zero,
      composeAdditive: zero,
    });
  }

  const downRes = assets.registerShaderProgram({
    code: SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.ssr-hit-color-downsample',
  });
  if (!downRes.ok) return downRes;

  const traceRes = assets.registerShaderProgram({
    code: SSR_TRACE_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_trace',
    layoutFamilyId: 0,
    label: 'standard.ssr-trace',
  });
  if (!traceRes.ok) return traceRes;

  const tempRes = assets.registerShaderProgram({
    code: SSR_TEMPORAL_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_temporal',
    layoutFamilyId: 0,
    label: 'standard.ssr-temporal',
  });
  if (!tempRes.ok) return tempRes;

  const mipRes = assets.registerShaderProgram({
    code: SSR_REFLECTION_MIP_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_reflection_mip',
    layoutFamilyId: 0,
    label: 'standard.ssr-reflection-mip',
  });
  if (!mipRes.ok) return mipRes;

  const composeRes = assets.registerShaderProgram({
    code: SSR_COMPOSE_WGSL,
    vertexEntryPoint: 'vs_ssr_compose',
    fragmentEntryPoint: 'fs_ssr_compose',
    layoutFamilyId: 0,
    vertexBufferLayouts: [],
    colorTargets: [
      {
        format: hdrFormat,
        blendState: {
          color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
          alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
        },
      },
    ],
    label: 'standard.ssr-compose',
  });
  if (!composeRes.ok) return composeRes;

  return ok({
    hitColorDownsample: downRes.value,
    traceCompute: traceRes.value,
    temporalCompute: tempRes.value,
    reflectionMipCompute: mipRes.value,
    composeAdditive: composeRes.value,
  });
}

function packSsrViewUbo(
  outF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  invVpScratch: Float32Array,
  prevVp: Float32Array,
  prevCamPos: Float32Array,
  hasPrevCamera: boolean,
  sceneColorHistoryValid: boolean,
  viewW: number,
  viewH: number,
  traceScale: number,
  temporalPhase: number,
): void {
  const vp = frame.camera.viewProj;
  kernelMat4Invert(vp, invVpScratch);
  const { near, far, isOrtho } = extractProjectionNearFar(frame.camera);

  // 0..15: worldViewProj
  outF32.set(vp, 0);
  // 16..31: inverseViewProj
  outF32.set(invVpScratch, 16);
  // 32..47: temporalPreviousViewProj
  outF32.set(hasPrevCamera ? prevVp : vp, 32);
  // 48..63: temporalCurrentViewProj
  outF32.set(vp, 48);
  // 64..67: temporalProjection [near, far, isOrtho, 0]
  outF32[64] = near;
  outF32[65] = far;
  outF32[66] = isOrtho;
  outF32[67] = 0;
  // 68..71: cameraPos.xyz, viewportWidth
  outF32[68] = frame.camera.position[0];
  outF32[69] = frame.camera.position[1];
  outF32[70] = frame.camera.position[2];
  outF32[71] = viewW;
  // 72..75: temporalPreviousCameraPos.xyz, historyValidFlag (w > 0.5 enables sceneColorHistory)
  outF32[72] = hasPrevCamera ? (prevCamPos[0] ?? 0) : frame.camera.position[0];
  outF32[73] = hasPrevCamera ? (prevCamPos[1] ?? 0) : frame.camera.position[1];
  outF32[74] = hasPrevCamera ? (prevCamPos[2] ?? 0) : frame.camera.position[2];
  outF32[75] = hasPrevCamera && sceneColorHistoryValid ? 1 : 0;
  // 76..79: ssrParams [maxDistance, thickness, maxRoughness, mode]
  // mode=4 enables glossy previous-frame sceneColorHistory sampling when available; mode=1 enables spatial SSR.
  const ssrCfg = frame.deferredSsrConfig;
  outF32[76] = Math.max(0.5, ssrCfg?.maxDistance ?? 24);
  outF32[77] = Math.max(0.01, ssrCfg?.thickness ?? 0.15);
  outF32[78] = Math.max(0.01, Math.min(1, ssrCfg?.maxRoughness ?? 0.55));
  outF32[79] = sceneColorHistoryValid ? 4 : 1;
  // 80..83: ssrQuality [traceScale, stepCount, rayCount, temporalPhase]
  // Exact 9f09ae2490~1 writeSsrQualityLanes: temporal multi-ray (4 rays x 8 steps) for stable edges.
  const multiRay = temporalPhase > 0;
  outF32[80] = traceScale;
  outF32[81] = multiRay ? 8 : 16;
  outF32[82] = multiRay ? 4 : 1;
  outF32[83] = temporalPhase;
  // 84..87: viewportHeight, pad
  outF32[84] = viewH;
  outF32[85] = 0;
  outF32[86] = 0;
  outF32[87] = 0;
}

export interface AddKernelDeferredSsrOptions {
  readonly hdrColor: KernelGraphTextureHandle;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly normalPacked: KernelGraphTextureHandle;
  readonly reflectionFallback: KernelGraphTextureHandle;
  readonly specularResponse: KernelGraphTextureHandle;
  readonly sceneTemporal: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly hdrFormat: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly traceScale?: number | undefined;
  readonly historyPool: TemporalHistoryPool;
  readonly shaders: KernelDeferredSsrShaders;
}

/**
 * Installs the full deferred HZB SSR pipeline onto `KernelRenderGraph` BEFORE
 * `addDeferredForwardOpaquePass`:
 *   1. `ssr-hit-color` (half-res linear scene color input)
 *   2. `ssr-trace` (HZB hierarchical raymarch + previous-frame sceneColorHistory reprojection)
 *   3. `ssr-temporal` (fixed-lattice temporal resolve via `TemporalHistoryPool`)
 *   4. `ssr-reflection-mip-1..N` (confidence-premultiplied roughness mip pyramid)
 *   5. `ssr-compose` (additive reflection composition directly onto `hdrColor`)
 *   6. `ssr-scene-color-history` (half-res snapshot feeding the next frame's SSR trace)
 */
export function addKernelDeferredSsrPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
): Result<void, KernelError> {
  const {
    hdrColor,
    mainDepth,
    normalPacked,
    reflectionFallback,
    specularResponse,
    sceneTemporal,
    hzb,
    hdrFormat,
    historyPool,
    shaders,
  } = options;
  if (shaders.traceCompute === 0 || shaders.composeAdditive === 0) {
    return ok(undefined);
  }

  const fullW = Math.max(1, options.width | 0);
  const fullH = Math.max(1, options.height | 0);
  const hitColorW = Math.max(1, Math.floor(fullW / 2));
  const hitColorH = Math.max(1, Math.floor(fullH / 2));
  const traceScale = options.traceScale ?? 1.0;
  const traceW = Math.max(1, Math.floor(fullW * traceScale));
  const traceH = Math.max(1, Math.floor(fullH * traceScale));
  const maxResolvedMips = Math.max(
    1,
    Math.min(SSR_REFLECTION_MAX_MIPS, Math.floor(Math.log2(Math.max(fullW, fullH))) + 1),
  );

  // Transient textures (aliased via KernelRenderGraph's TransientTexturePool)
  const hitColorRes = builder.createTexture('ssr-hit-color', {
    format: hdrFormat,
    width: hitColorW,
    height: hitColorH,
  });
  if (!hitColorRes.ok) return hitColorRes;
  const hitColor = hitColorRes.value;

  const traceTexRes = builder.createTexture('ssr-trace', {
    format: 'rgba16float',
    width: traceW,
    height: traceH,
  });
  if (!traceTexRes.ok) return traceTexRes;
  const traceTex = traceTexRes.value;

  const reactivityRes = builder.createTexture('ssr-hit-reactivity', {
    format: 'r32float',
    width: traceW,
    height: traceH,
  });
  if (!reactivityRes.ok) return reactivityRes;
  const reactivityTex = reactivityRes.value;

  const resolvedRes = builder.createTexture('ssr-resolved', {
    format: 'rgba16float',
    width: fullW,
    height: fullH,
    mipLevelCount: maxResolvedMips,
  });
  if (!resolvedRes.ok) return resolvedRes;
  const resolvedTex = resolvedRes.value;
  const resolvedMipViews: KernelGraphTextureViewHandle[] = [];
  for (let m = 0; m < maxResolvedMips; m++) {
    resolvedMipViews.push(builder.view(resolvedTex, { baseMipLevel: m, mipLevelCount: 1 }));
  }
  const resolvedAllMips = builder.view(resolvedTex, {
    baseMipLevel: 0,
    mipLevelCount: maxResolvedMips,
  });

  // Persistent double-buffered history slots in TemporalHistoryPool (reclaimed by trimPoolTextures() / dispose())
  let colorHistSlot: TemporalHistorySlot | undefined;
  let reflHistSlot: TemporalHistorySlot | undefined;
  let surfaceHistSlot: TemporalHistorySlot | undefined;

  const resolveColorHist = (): TemporalHistorySlot | undefined => {
    const r = historyPool.acquire('ssr-scene-color-history', {
      width: hitColorW,
      height: hitColorH,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: SSR_COLOR_HISTORY_USAGE,
      labelPrefix: 'ssr-scene-color-history-',
      seedZeros: true,
    });
    colorHistSlot = r.ok ? r.value : undefined;
    return colorHistSlot;
  };
  const resolveReflHist = (): TemporalHistorySlot | undefined => {
    const r = historyPool.acquire('ssr-history', {
      width: fullW,
      height: fullH,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: SSR_HISTORY_STORAGE_USAGE,
      labelPrefix: 'ssr-history-',
      seedZeros: true,
    });
    reflHistSlot = r.ok ? r.value : undefined;
    return reflHistSlot;
  };
  const resolveSurfaceHist = (): TemporalHistorySlot | undefined => {
    const r = historyPool.acquire('ssr-surface', {
      width: fullW,
      height: fullH,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: SSR_HISTORY_STORAGE_USAGE,
      labelPrefix: 'ssr-surface-',
      seedZeros: true,
    });
    surfaceHistSlot = r.ok ? r.value : undefined;
    return surfaceHistSlot;
  };

  const colorHistReadRes = builder.importTexture(
    'ssr-scene-color-history-read',
    { format: hdrFormat, width: hitColorW, height: hitColorH },
    () => resolveColorHist()?.read ?? (0 as TextureOrTempId),
  );
  if (!colorHistReadRes.ok) return colorHistReadRes;
  const colorHistWriteRes = builder.importTexture(
    'ssr-scene-color-history-write',
    { format: hdrFormat, width: hitColorW, height: hitColorH },
    () => resolveColorHist()?.write ?? (0 as TextureOrTempId),
  );
  if (!colorHistWriteRes.ok) return colorHistWriteRes;

  const reflHistReadRes = builder.importTexture(
    'ssr-history-read',
    { format: 'rgba16float', width: fullW, height: fullH },
    () => resolveReflHist()?.read ?? (0 as TextureOrTempId),
  );
  if (!reflHistReadRes.ok) return reflHistReadRes;
  const reflHistWriteRes = builder.importTexture(
    'ssr-history-write',
    { format: 'rgba16float', width: fullW, height: fullH },
    () => resolveReflHist()?.write ?? (0 as TextureOrTempId),
  );
  if (!reflHistWriteRes.ok) return reflHistWriteRes;

  const surfaceHistReadRes = builder.importTexture(
    'ssr-surface-read',
    { format: 'rgba8unorm', width: fullW, height: fullH },
    () => resolveSurfaceHist()?.read ?? (0 as TextureOrTempId),
  );
  if (!surfaceHistReadRes.ok) return surfaceHistReadRes;
  const surfaceHistWriteRes = builder.importTexture(
    'ssr-surface-write',
    { format: 'rgba8unorm', width: fullW, height: fullH },
    () => resolveSurfaceHist()?.write ?? (0 as TextureOrTempId),
  );
  if (!surfaceHistWriteRes.ok) return surfaceHistWriteRes;

  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });

  // Pre-allocated zero-GC scratch state
  const viewUboF32 = new Float32Array(KERNEL_SSR_VIEW_UBO_BYTES / 4);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const tempParamsBuf = new ArrayBuffer(SSR_TEMPORAL_PARAMS_BYTES);
  const tempParamsU32 = new Uint32Array(tempParamsBuf);
  const tempParamsF32 = new Float32Array(tempParamsBuf);
  const tempParamsBytes = new Uint8Array(tempParamsBuf);
  const invVpScratch = new Float32Array(16);
  const prevVp = new Float32Array(16);
  const prevCamPos = new Float32Array(3);
  const prevJitter = new Float32Array(2);
  let hasPrevCamera = false;
  let temporalPhase = 0;

  // Pass 1: Downsample current HDR color to half-res linear hit color
  let hitDownBg: BindingSetId = 0 as BindingSetId;
  const hitColorPass = builder.addRasterPass('ssr-hit-color', {
    when: (frame) => !frame.compositeOnly,
    reads: [hdrColor],
    colorAttachments: [
      { target: hitColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, hdrColor);
      b.bindSampler(1, frame.postSampler);
      hitDownBg = b.finish();
    },
    encode(pass) {
      if (hitDownBg === 0) return;
      pass.drawFullscreen(shaders.hitColorDownsample, hitDownBg);
    },
  });
  if (!hitColorPass.ok) return hitColorPass;

  // Pass 2: HZB SSR compute trace (reads shared HZB + half-res hitColor + previous-frame sceneColorHistory)
  let traceBg: BindingSetId = 0 as BindingSetId;
  const tracePass = builder.addComputePass('ssr-trace', {
    when: (frame) => !frame.compositeOnly,
    textureReads: [
      depthView,
      normalPacked,
      hitColor,
      hzb.pyramidView,
      reflectionFallback,
      sceneTemporal,
      colorHistReadRes.value,
    ],
    textureWrites: [traceTex, reactivityTex],
    prepare(frame, res) {
      const isTemporal = frame.camera.jitterNdc !== undefined;
      const phase = isTemporal ? temporalPhase + 1 : 0;
      const colorHistValid = colorHistSlot?.historyValid === true;
      packSsrViewUbo(
        viewUboF32,
        frame,
        invVpScratch,
        prevVp,
        prevCamPos,
        hasPrevCamera,
        colorHistValid,
        fullW,
        fullH,
        traceScale,
        phase,
      );
      const u = res.writeUniform(viewUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      res.bindTexture(b, 3, hitColor);
      res.bindTexture(b, 4, hzb.pyramidView);
      res.bindTexture(b, 5, reflectionFallback);
      res.bindTexture(b, 6, sceneTemporal);
      res.bindTexture(b, 7, colorHistReadRes.value);
      res.bindTexture(b, 8, traceTex);
      res.bindTexture(b, 9, reactivityTex);
      traceBg = b.finish();
    },
    encode(pass) {
      if (traceBg === 0) return;
      pass.dispatch(
        shaders.traceCompute,
        traceBg,
        0,
        0,
        Math.ceil(traceW / 8),
        Math.ceil(traceH / 8),
        1,
      );
    },
  });
  if (!tracePass.ok) return tracePass;

  // Pass 3: Fixed-lattice temporal SSR resolve -> writes history, surface, and resolved mip 0
  const resolvedMip0 = resolvedMipViews[0] as KernelGraphTextureViewHandle;
  let temporalBg: BindingSetId = 0 as BindingSetId;
  const temporalPass = builder.addComputePass('ssr-temporal', {
    when: (frame) => !frame.compositeOnly,
    textureReads: [
      traceTex,
      depthView,
      normalPacked,
      reflHistReadRes.value,
      sceneTemporal,
      surfaceHistReadRes.value,
      reactivityTex,
    ],
    textureWrites: [reflHistWriteRes.value, resolvedMip0, surfaceHistWriteRes.value],
    prepare(frame, res) {
      const histValid =
        hasPrevCamera &&
        reflHistSlot?.historyValid === true &&
        surfaceHistSlot?.historyValid === true;
      const jitter = frame.camera.jitterNdc;
      const currJitterU = jitter !== undefined ? jitter[0] * 0.5 : 0;
      const currJitterV = jitter !== undefined ? -jitter[1] * 0.5 : 0;
      tempParamsU32[0] = histValid ? 1 : 0;
      tempParamsF32[1] = 0.9; // maxHistoryWeight
      tempParamsF32[2] = 0.1; // depthThreshold
      tempParamsF32[3] = 0.9; // normalThreshold
      tempParamsF32[4] = currJitterU;
      tempParamsF32[5] = currJitterV;
      tempParamsF32[6] = prevJitter[0] ?? 0;
      tempParamsF32[7] = prevJitter[1] ?? 0;

      const uParams = res.writeUniform(tempParamsBytes);
      const uView = res.writeUniform(viewUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, traceTex);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      res.bindTexture(b, 3, reflHistReadRes.value);
      res.bindTexture(b, 4, sceneTemporal);
      b.bindUniformSlice(5, uParams.offset, uParams.length);
      b.bindUniformSlice(6, uView.offset, uView.length);
      res.bindTexture(b, 7, surfaceHistReadRes.value);
      res.bindTexture(b, 8, reactivityTex);
      res.bindTexture(b, 9, reflHistWriteRes.value);
      res.bindTexture(b, 10, resolvedMip0);
      res.bindTexture(b, 11, surfaceHistWriteRes.value);
      temporalBg = b.finish();

      // Record camera state for the next frame's reprojection
      prevVp.set(frame.camera.viewProj);
      prevCamPos[0] = frame.camera.position[0];
      prevCamPos[1] = frame.camera.position[1];
      prevCamPos[2] = frame.camera.position[2];
      prevJitter[0] = currJitterU;
      prevJitter[1] = currJitterV;
      hasPrevCamera = true;
      temporalPhase = (temporalPhase + 1) & 0x7fff;
    },
    encode(pass) {
      if (temporalBg === 0) return;
      pass.dispatch(
        shaders.temporalCompute,
        temporalBg,
        0,
        0,
        Math.ceil(fullW / 8),
        Math.ceil(fullH / 8),
        1,
      );
    },
  });
  if (!temporalPass.ok) return temporalPass;

  // Pass 4: Roughness reflection mip chain (confidence-premultiplied 2x2 reductions)
  let mipW = fullW;
  let mipH = fullH;
  for (let m = 1; m < maxResolvedMips; m++) {
    mipW = Math.max(1, Math.floor(mipW / 2));
    mipH = Math.max(1, Math.floor(mipH / 2));
    const dw = mipW;
    const dh = mipH;
    const srcMip = resolvedMipViews[m - 1] as KernelGraphTextureViewHandle;
    const dstMip = resolvedMipViews[m] as KernelGraphTextureViewHandle;
    let mipBg: BindingSetId = 0 as BindingSetId;
    const mipPass = builder.addComputePass(`ssr-reflection-mip-${m}`, {
      when: (frame) => !frame.compositeOnly,
      textureReads: [srcMip],
      textureWrites: [dstMip],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, srcMip);
        res.bindTexture(b, 1, dstMip);
        mipBg = b.finish();
      },
      encode(pass) {
        if (mipBg === 0) return;
        pass.dispatch(
          shaders.reflectionMipCompute,
          mipBg,
          0,
          0,
          Math.ceil(dw / 8),
          Math.ceil(dh / 8),
          1,
        );
      },
    });
    if (!mipPass.ok) return mipPass;
  }

  // Pass 5: Additive SSR composition directly onto `hdrColor` (zero extra full-res copy)
  let composeBg: BindingSetId = 0 as BindingSetId;
  const composePass = builder.addRasterPass('ssr-compose', {
    when: (frame) => !frame.compositeOnly,
    reads: [resolvedAllMips, reflectionFallback, specularResponse, normalPacked],
    colorAttachments: [{ target: hdrColor, loadOp: 'load', storeOp: 'store' }],
    prepare(frame, res) {
      const u = res.writeUniform(viewUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, resolvedAllMips);
      res.bindTexture(b, 1, reflectionFallback);
      res.bindTexture(b, 2, specularResponse);
      res.bindTexture(b, 3, normalPacked);
      b.bindSampler(4, frame.postSampler);
      b.bindUniformSlice(5, u.offset, u.length);
      composeBg = b.finish();
    },
    encode(pass) {
      if (composeBg === 0) return;
      pass.setShaderPipeline(shaders.composeAdditive, 0, 2, 0);
      pass.setBindGroup(0, composeBg);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!composePass.ok) return composePass;

  // Pass 6: Capture half-res linear scene color history for the next frame's SSR trace
  let histSnapBg: BindingSetId = 0 as BindingSetId;
  const histSnapPass = builder.addRasterPass('ssr-scene-color-history', {
    when: (frame) => !frame.compositeOnly,
    reads: [hdrColor],
    colorAttachments: [
      {
        target: colorHistWriteRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, hdrColor);
      b.bindSampler(1, frame.postSampler);
      histSnapBg = b.finish();
    },
    encode(pass) {
      if (histSnapBg === 0) return;
      pass.drawFullscreen(shaders.hitColorDownsample, histSnapBg);
    },
  });
  if (!histSnapPass.ok) return histSnapPass;

  return ok(undefined);
}

// ---------------------------------------------------------------------------
// Forward HZB SSR Feature (replaces deleted naive `features/ssr-feature.ts`)
// ---------------------------------------------------------------------------

export interface SsrKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxDistance?: number | undefined;
  readonly maxRoughness?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SsrKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
}

/**
 * Creates an HZB-accelerated Screen-Space Reflections (`SsrKernelFeature`) running on
 * `KernelRenderGraph` over the shared per-view HZB Depth Pyramid, G-Buffer normals/roughness,
 * and optional previous-frame scene color history via `TemporalHistoryPool`.
 * Consumes `@forgeax/engine-shader` (`depth-pyramid-*`, `ssr-ray.wgsl`, `ssr-forward.wgsl`).
 */
export function createSsrKernelFeature(
  assets: KernelAssetApi,
  options: SsrKernelFeatureOptions = {},
): Result<SsrKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.ssr';
  const supportsCompute = options.supportsCompute ?? true;

  const hzbShadersRes = createKernelDepthPyramidShaders(assets, supportsCompute);
  if (!hzbShadersRes.ok) return hzbShadersRes;
  const hzbShaders = hzbShadersRes.value;

  const fwdRes = assets.registerShaderProgram({
    code: SSR_FORWARD_HZB_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.hzb-forward`,
  });
  if (!fwdRes.ok) return fwdRes;

  const fwdMsaaRes = assets.registerShaderProgram({
    code: SSR_FORWARD_HZB_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.hzb-forward.msaa`,
  });
  const downRes = assets.registerShaderProgram({
    code: SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.history-downsample`,
  });
  if (!downRes.ok) return downRes;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${prefix}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const traceShader: ShaderProgramId = fwdRes.value;
  const traceMsaaShader: ShaderProgramId = fwdMsaaRes.ok ? fwdMsaaRes.value : traceShader;
  const downsampleShader: ShaderProgramId = downRes.value;
  const linearSampler: SamplerId = samplerRes.value;

  const viewUboF32 = new Float32Array(KERNEL_SSR_VIEW_UBO_BYTES / 4);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const extraUboF32 = new Float32Array(20); // inv_view(16) + params(4)
  const extraUboBytes = new Uint8Array(extraUboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const prevVp = new Float32Array(16);
  const prevCamPos = new Float32Array(3);
  let hasPrevCamera = false;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const gbufNormal = targets.extras?.gbufNormal;
      const gbufRough = targets.extras?.gbufRoughness;
      if (targets.sceneDepth === undefined || gbufNormal === undefined || gbufRough === undefined) {
        return ok(undefined);
      }

      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });

      // Reuse shared per-view HZB if already built, otherwise build it once and publish into `targets.extras.hzb`
      let hzbTex = targets.extras?.hzb;
      if (hzbTex === undefined) {
        const hzbRes = addKernelDepthPyramidPasses(builder, {
          label: 'hzb',
          depth: targets.sceneDepth,
          supportsCompute,
          shaders: hzbShaders,
        });
        if (!hzbRes.ok) return hzbRes;
        hzbTex = hzbRes.value.texture;
        targets.setExtra?.('hzb', hzbTex);
      }

      const outRes = builder.createTexture(`${prefix}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      const historyPool = options.historyPool;
      let histSlot: TemporalHistorySlot | undefined;
      let histReadHandle: KernelGraphTextureHandle | undefined;
      let histWriteHandle: KernelGraphTextureHandle | undefined;

      if (historyPool !== undefined) {
        const resolveHist = (
          frame: KernelStandardPipelineFrame,
        ): TemporalHistorySlot | undefined => {
          const hw = Math.max(1, Math.floor(frame.width / 2));
          const hh = Math.max(1, Math.floor(frame.height / 2));
          const r = historyPool.acquire(`${prefix}.scene-color-history`, {
            width: hw,
            height: hh,
            format: TEXTURE_FORMAT_RGBA16_FLOAT,
            usage: SSR_COLOR_HISTORY_USAGE,
            labelPrefix: 'ssr-forward-history-',
            seedZeros: true,
          });
          histSlot = r.ok ? r.value : undefined;
          return histSlot;
        };
        const rRes = builder.importTexture(
          `${prefix}.history-read`,
          { format: hdrFormat },
          (frame) => resolveHist(frame)?.read ?? (0 as TextureOrTempId),
        );
        if (!rRes.ok) return rRes;
        histReadHandle = rRes.value;
        const wRes = builder.importTexture(
          `${prefix}.history-write`,
          { format: hdrFormat },
          (frame) => resolveHist(frame)?.write ?? (0 as TextureOrTempId),
        );
        if (!wRes.ok) return wRes;
        histWriteHandle = wRes.value;
      }

      let bgId: BindingSetId = 0 as BindingSetId;
      const reads = [srcColor, depthView, hzbTex, gbufNormal, gbufRough];
      if (histReadHandle !== undefined) reads.push(histReadHandle);

      const passRes = builder.addRasterPass(`${prefix}.trace`, {
        reads,
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const useHist =
            hasPrevCamera && histSlot?.historyValid === true && histReadHandle !== undefined;
          const vp = frame.camera.viewProj;
          kernelMat4Invert(vp, invVpScratch);
          if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
            kernelMat4Invert(frame.camera.view, invViewScratch);
          } else {
            invViewScratch.set(IDENTITY_MAT4);
          }
          const { near, far, isOrtho } = extractProjectionNearFar(frame.camera);

          viewUboF32.set(vp, 0);
          viewUboF32.set(invVpScratch, 16);
          viewUboF32.set(hasPrevCamera ? prevVp : vp, 32);
          viewUboF32.set(vp, 48);
          viewUboF32[64] = near;
          viewUboF32[65] = far;
          viewUboF32[66] = isOrtho;
          viewUboF32[67] = 0;
          viewUboF32[68] = frame.camera.position[0];
          viewUboF32[69] = frame.camera.position[1];
          viewUboF32[70] = frame.camera.position[2];
          viewUboF32[71] = Math.max(1, frame.width);
          viewUboF32[72] = hasPrevCamera ? (prevCamPos[0] ?? 0) : frame.camera.position[0];
          viewUboF32[73] = hasPrevCamera ? (prevCamPos[1] ?? 0) : frame.camera.position[1];
          viewUboF32[74] = hasPrevCamera ? (prevCamPos[2] ?? 0) : frame.camera.position[2];
          viewUboF32[75] = useHist ? 1 : 0;
          viewUboF32[76] = Math.max(0.5, options.maxDistance ?? 24.0);
          viewUboF32[77] = Math.max(0.01, options.thickness ?? 0.08);
          viewUboF32[78] = Math.max(0.05, options.maxRoughness ?? 0.55);
          viewUboF32[79] = 3.0; // enables forwardSsrOpaque when history valid
          viewUboF32[80] = 1.0;
          viewUboF32[81] = 24;
          viewUboF32[82] = 1;
          viewUboF32[83] = 0;
          viewUboF32[84] = Math.max(1, frame.height);
          viewUboF32[85] = 0;
          viewUboF32[86] = 0;
          viewUboF32[87] = 0;

          extraUboF32.set(invViewScratch, 0);
          extraUboF32[16] = options.intensity ?? 1.0;
          extraUboF32[17] =
            frame.gbufferNormalMode === 'view-packed'
              ? 1
              : frame.gbufferNormalMode === 'world'
                ? 2
                : 0;
          extraUboF32[18] = useHist ? 1 : 0;
          extraUboF32[19] = 0;

          const uView = res.writeUniform(viewUboBytes);
          const uExtra = res.writeUniform(extraUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uView.offset, uView.length);
          b.bindUniformSlice(1, uExtra.offset, uExtra.length);
          res.bindTexture(b, 2, srcColor);
          res.bindTexture(b, 3, depthView);
          res.bindTexture(b, 4, hzbTex);
          res.bindTexture(b, 5, gbufNormal);
          res.bindTexture(b, 6, gbufRough);
          res.bindTexture(b, 7, histReadHandle ?? srcColor);
          bgId = b.finish();

          prevVp.set(vp);
          prevCamPos[0] = frame.camera.position[0];
          prevCamPos[1] = frame.camera.position[1];
          prevCamPos[2] = frame.camera.position[2];
          hasPrevCamera = true;
        },
        encode: (pass, frame) => {
          if (bgId === 0) return;
          pass.drawFullscreen(frame.sampleCount === 4 ? traceMsaaShader : traceShader, bgId);
        },
      });
      if (!passRes.ok) return passRes;

      if (histWriteHandle !== undefined) {
        let histBg: BindingSetId = 0 as BindingSetId;
        const snapPass = builder.addRasterPass(`${prefix}.history-snapshot`, {
          reads: [outRes.value],
          colorAttachments: [
            {
              target: histWriteHandle,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 1],
            },
          ],
          prepare(_frame, res) {
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, outRes.value);
            b.bindSampler(1, linearSampler);
            histBg = b.finish();
          },
          encode(pass) {
            if (histBg === 0) return;
            pass.drawFullscreen(downsampleShader, histBg);
          },
        });
        if (!snapPass.ok) return snapPass;
      }

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    dispose() {
      if (disposed) return;
      disposed = true;
      assets.destroySampler(linearSampler);
    },
  });
}
