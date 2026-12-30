// Shared RenderPath stage pass emitters reused across Mobile1PassForward, DesktopForward, and Deferred.

import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import {
  addBackgroundTexturePass,
  addDebugAndUiOverlayPasses,
  addDepthResolvePass,
  addOpaqueScenePass,
  addPlanarDepthPrefilterPass,
  addPresentBlitPass,
  addSkyboxPass,
  addSsrSceneColorHistoryPass,
  addStandardBloomV2Passes,
  addStandardOpaqueFogAndUnfoggedPhase,
  addStandardOutputV2Phase,
  addTransmissionScenePasses,
  addTransparentScenePass,
  DRAW_FLAG_INSTANCING,
  depthFormatHasStencil,
  ensurePostProcessCoveragePass,
  ensureSharedPostSceneColorHalf,
  FORWARD_INLINE_SSR_HZB_MIPS,
  finishRemainingPostAndBlit,
  hasDeferredShaderDescriptor,
  hasFusedBeforePresentFeature,
  installOptionalDynamicGiSecondaryRefl,
  installOptionalDynamicGiTranslucencyRcRefl,
  type KernelCustomDeferredGbufferQueue,
  type KernelDepthPyramidGraphOutput,
  type KernelStandardGraphTopology,
  kernelMat4Invert,
  OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE,
  PASS_TAG_FORWARD_TRANSPARENT,
  prepareFallbackOitDrawList,
  resolveDeferredGbufferPassShader,
  resolveRenderScaledExtent,
  SHARED_VIEW_HZB_EXTRA_KEY,
  SORT_FRONT_TO_BACK,
  type StandardGraphTargets,
  shouldRenderStandardTransparentPass,
  shouldRenderWaterSlwPass,
} from '@forgeax/engine-shader/kernel-frame';
import { COLOR_DOMAIN_LINEAR_HDR } from '../../command-stream.js';
import { type KernelError, kernelErr, ok, type Result } from '../../errors.js';
import type { RenderPluginSlotRegistry } from '../../graph/render-plugin-host.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphColorAttachment,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId, TextureOrTempId } from '../../handles.js';
import {
  filterExcludedFeatures,
  hasActiveStageFeature,
  hasTonemapReplacingPostFeature,
  type KernelStandardPipelineRuntimeDeps,
  type KernelWaterSlwShaders,
  type KernelWaterSlwTileBuffers,
  resolveInternalSceneSizeDesc,
  runFeatureStages,
} from './targets.js';

export const STANDARD_FORWARD_OPAQUE_UNFOGGED_LABEL = 'standard-forward-opaque-unfogged';

let warnedMissingOitSlot = false;
function resolveActiveOitPassEmitter(
  topology: KernelStandardGraphTopology,
  deps: KernelStandardPipelineRuntimeDeps | undefined,
) {
  if (topology.oitEnabled !== true || topology.directTargetOutput === true) return undefined;
  const addOitPasses = deps?.slots?.get('oit')?.addStandardOitPasses;
  if (addOitPasses === undefined && !warnedMissingOitSlot) {
    warnedMissingOitSlot = true;
    console.warn(
      '[forgeax/render] oitEnabled requested but oit slot is missing; keeping full sorted transparent queue [2501, 5000] (install oitPlugin from @forgeax/engine/render-kernel/plugins/oit).',
    );
  }
  return addOitPasses;
}

const WATER_SLW_COMPOSITE_UBO_BYTES = 240;
const WATER_SLW_SSR_PARAMS_BYTES = 80;
const FORWARD_SLW_VIEW_UNIFORM_BYTES = 2048;
const FORWARD_SLW_SSR_PARAMS_X_F32_OFFSET = 468;
const FORWARD_SLW_SSR_PROJ_META_W_F32_OFFSET = 475;
const FORWARD_SLW_SUBSURFACE_META_W_U32_OFFSET = 511;
const FORWARD_SLW_DYNAMIC_GI_GI_BIT = 1;
const FORWARD_SLW_DYNAMIC_GI_SSR_BIT = 2;
const FORWARD_SLW_DYNAMIC_GI_BIT = 8;
const FORWARD_SLW_CURRENT_FRAME_SSR_BIT = 16;

interface FrameResourcesWithUniformSlice {
  readonly recorder?: {
    readonly uniformDataSlice?: Uint8Array;
  };
}
const WATER_SLW_IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function selectSlwDeferredQueueShader(
  frame: KernelStandardPipelineFrame,
  entry: KernelCustomDeferredGbufferQueue,
  compact: boolean,
  withTemporal: boolean,
): ShaderProgramId | undefined {
  return resolveDeferredGbufferPassShader(frame, entry, {
    compact,
    withTemporal,
    hasSubsurfaceContext: false,
  }).shaderId;
}

function slwQueueSupportsTemporal(
  queues: readonly KernelCustomDeferredGbufferQueue[],
  compact: boolean,
): boolean {
  for (let i = 0; i < queues.length; i++) {
    const q = queues[i];
    if (q === undefined || !hasDeferredShaderDescriptor(q.temporal, compact)) return false;
  }
  return queues.length > 0;
}

function packWaterSlwEnvRotation(
  f32: Float32Array,
  qRot: readonly [number, number, number, number] | undefined,
): void {
  if (qRot === undefined) {
    f32.set(WATER_SLW_IDENTITY_MAT4, 16);
    return;
  }
  // Pack conjugate/inverse rotation R(q^-1) so world-space reflection direction aligns with PBR & forward SLW.
  const qx = -qRot[0];
  const qy = -qRot[1];
  const qz = -qRot[2];
  const qw = qRot[3];
  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;
  f32[16] = 1 - 2 * (yy + zz);
  f32[17] = 2 * (xy + wz);
  f32[18] = 2 * (xz - wy);
  f32[19] = 0;
  f32[20] = 2 * (xy - wz);
  f32[21] = 1 - 2 * (xx + zz);
  f32[22] = 2 * (yz + wx);
  f32[23] = 0;
  f32[24] = 2 * (xz + wy);
  f32[25] = 2 * (yz - wx);
  f32[26] = 1 - 2 * (xx + yy);
  f32[27] = 0;
  f32[31] = 1;
}

function resolveWaterSlwVolFogMaxDist(
  frame: KernelStandardPipelineFrame,
  hasVolumetricFog3d: boolean,
  waterUnderwater: boolean,
): number {
  if (!hasVolumetricFog3d || waterUnderwater) return 0;
  const d = frame.volumetricFogMaxDist;
  return d !== undefined && Number.isFinite(d) && d > 0 ? d : 0;
}

function resolveWaterCameraNearFar(
  camera: KernelStandardPipelineFrame['camera'],
  deps?: KernelStandardPipelineRuntimeDeps,
): { readonly near: number; readonly far: number; readonly isOrtho: number } {
  const extractNearFar = deps?.slots?.get('hzb')?.extractProjectionNearFar;
  if (extractNearFar !== undefined) return extractNearFar(camera);
  return {
    near: Math.max(1e-4, camera.near ?? 0.1),
    far: Math.max(1, camera.far ?? 1000),
    isOrtho: 0,
  };
}

export function packWaterSlwCompositeParams(
  f32: Float32Array,
  u32: Uint32Array,
  invVpScratch: Float32Array,
  frame: KernelStandardPipelineFrame,
  width: number,
  height: number,
  waterUnderwater: boolean,
  ssrEnabled: boolean,
  dynamicGiEnabled: boolean,
  hasVolumetricFog3d: boolean,
  dynamicGiMaxReflectionRoughness?: number,
  deps?: KernelStandardPipelineRuntimeDeps,
): void {
  f32.fill(0);
  kernelMat4Invert(frame.camera.viewProj, invVpScratch);
  f32.set(invVpScratch, 0);
  packWaterSlwEnvRotation(f32, frame.envCubeRotation);
  const { near, far, isOrtho } = resolveWaterCameraNearFar(frame.camera, deps);
  f32[32] = near;
  f32[33] = far;
  f32[34] = isOrtho;
  f32[35] =
    frame.preExposure !== undefined && Number.isFinite(frame.preExposure) && frame.preExposure > 0
      ? frame.preExposure
      : 1.0;
  f32[36] = frame.camera.position[0];
  f32[37] = frame.camera.position[1];
  f32[38] = frame.camera.position[2];
  f32[39] = Math.max(0, (frame.envCubeMipCount ?? 1) - 1);
  const safeW = Math.max(2, width);
  const safeH = Math.max(2, height);
  f32[40] = Math.min(0.5, 0.55 / safeW);
  f32[41] = Math.min(0.5, 0.55 / safeH);
  f32[42] = Math.max(0.5, (safeW - 0.55) / safeW);
  f32[43] = Math.max(0.5, (safeH - 0.55) / safeH);
  const hasEnvCube = frame.envCubeTextureId !== undefined && frame.envCubeTextureId !== 0;
  f32[44] = frame.envCubeIntensity ?? 1.0;
  f32[45] = frame.skylight?.intensity ?? 1.0;
  f32[46] = frame.envCubeYInverted === true ? 1.0 : 0.0;
  f32[47] = hasEnvCube ? 1.0 : 0.0;
  const sky = frame.skylight;
  if (sky !== undefined && (sky.intensity ?? 1) > 0) {
    f32[48] = sky.skyColor[0];
    f32[49] = sky.skyColor[1];
    f32[50] = sky.skyColor[2];
    f32[51] = 1.0;
    const gnd = sky.groundColor ?? [0, 0, 0];
    f32[52] = gnd[0];
    f32[53] = gnd[1];
    f32[54] = gnd[2];
  }
  const volFogMaxDist = resolveWaterSlwVolFogMaxDist(frame, hasVolumetricFog3d, waterUnderwater);
  f32[55] = volFogMaxDist;
  // Keep cameraIsUnderWater disabled in the SLW composite buffer: enabling the
  // legacy underwater branch multiplies Snell-window sky transmittance by
  // (1 - EnvBRDF) * vec3(0.1, 0.1, 0.8), crushing daytime underwater upward views to night sky.
  u32[56] = 0;
  u32[57] = ssrEnabled ? 1 : 0;
  const maxRoughClamped = Math.min(1.0, Math.max(0.08, dynamicGiMaxReflectionRoughness ?? 0.4));
  u32[58] = dynamicGiEnabled ? (1 | (Math.round(maxRoughClamped * 65535) << 16)) >>> 0 : 0;
  u32[59] = volFogMaxDist > 0 ? 1 : 0;
}

function addWaterSsrClearPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  waterSsrRadiance: KernelGraphTextureHandle,
  isActive?: () => boolean,
): Result<void, KernelError> {
  return builder.addRasterPass('water-ssr-clear', {
    when: (frame) => !frame.compositeOnly && (isActive === undefined || isActive()),
    colorAttachments: [
      {
        target: waterSsrRadiance,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    encode() {},
  });
}

function patchForwardSlwViewUniform(
  fwdSlwViewBytes: Uint8Array,
  fwdSlwViewF32: Float32Array,
  fwdSlwViewU32: Uint32Array,
  uniformSlice: Uint8Array,
  viewUniformOffset: number,
  hasDynamicGiGi: boolean,
  hasActiveWaterSec: boolean,
): void {
  fwdSlwViewBytes.set(
    uniformSlice.subarray(viewUniformOffset, viewUniformOffset + FORWARD_SLW_VIEW_UNIFORM_BYTES),
  );
  // Protect R10ST-Fix3: disable pre-water seabed 2D SSAO multiplication on the water surface.
  fwdSlwViewF32[FORWARD_SLW_SSR_PROJ_META_W_F32_OFFSET] = 0;
  let metaBits = fwdSlwViewU32[FORWARD_SLW_SUBSURFACE_META_W_U32_OFFSET] ?? 0;
  if (hasActiveWaterSec) {
    if (hasDynamicGiGi) {
      metaBits |= FORWARD_SLW_DYNAMIC_GI_GI_BIT;
    } else {
      metaBits &= ~FORWARD_SLW_DYNAMIC_GI_GI_BIT;
    }
    metaBits |= FORWARD_SLW_DYNAMIC_GI_BIT;
    metaBits &= ~(FORWARD_SLW_DYNAMIC_GI_SSR_BIT | FORWARD_SLW_CURRENT_FRAME_SSR_BIT);
  } else {
    // Forward SLW disables inline SSR against pre-water HZB to prevent seabed tunneling
    // when ScreenSpaceReflection is mounted.
    fwdSlwViewF32[FORWARD_SLW_SSR_PARAMS_X_F32_OFFSET] = 0;
    metaBits &= ~(FORWARD_SLW_DYNAMIC_GI_SSR_BIT | FORWARD_SLW_DYNAMIC_GI_BIT);
    if (hasDynamicGiGi) {
      metaBits |= FORWARD_SLW_DYNAMIC_GI_GI_BIT | FORWARD_SLW_CURRENT_FRAME_SSR_BIT;
    } else {
      metaBits &= ~(FORWARD_SLW_DYNAMIC_GI_GI_BIT | FORWARD_SLW_CURRENT_FRAME_SSR_BIT);
    }
  }
  fwdSlwViewU32[FORWARD_SLW_SUBSURFACE_META_W_U32_OFFSET] = metaBits >>> 0;
}

function ensureWaterSlwPreWaterHzb(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  allocated: StandardGraphTargets,
  waterOpaqueDepth: KernelGraphTextureHandle,
  scaledW: number,
  scaledH: number,
  deps: KernelStandardPipelineRuntimeDeps,
  when?: (frame: KernelStandardPipelineFrame) => boolean,
): Result<KernelDepthPyramidGraphOutput | undefined, KernelError> {
  const existing = allocated.targets.extraMeta.waterSlwOpaqueHzb as
    | KernelDepthPyramidGraphOutput
    | undefined;
  const addDepthPyramid = deps.slots?.get('hzb')?.addDepthPyramidPasses;
  if (
    existing !== undefined ||
    deps.depthPyramidShaders === undefined ||
    addDepthPyramid === undefined
  ) {
    return ok(existing);
  }
  return addDepthPyramid(builder, {
    label: 'water-opaque-hzb',
    depth: waterOpaqueDepth,
    width: scaledW,
    height: scaledH,
    mipLevelLimit: FORWARD_INLINE_SSR_HZB_MIPS,
    supportsCompute: true,
    shaders: deps.depthPyramidShaders,
    targets: allocated.targets as MutableKernelPipelineTargets,
    ...(when === undefined ? {} : { when }),
  });
}

function collectForwardSlwReads(
  base: KernelGraphTextureHandle,
  optional: readonly (KernelGraphTextureHandle | undefined)[],
): KernelGraphTextureHandle[] {
  const out: KernelGraphTextureHandle[] = [base];
  for (const tex of optional) {
    if (tex !== undefined && !out.includes(tex)) out.push(tex);
  }
  return out;
}

function addDeferredWaterSsrTracePass(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly preWaterHzb: KernelDepthPyramidGraphOutput;
  readonly isCompact: boolean;
  readonly dgbuf: NonNullable<StandardGraphTargets['deferredGbuffer']>;
  readonly waterDepthView: KernelGraphTextureRef;
  readonly sceneNoWaterDepthView: KernelGraphTextureRef;
  readonly waterBackdrop: KernelGraphTextureHandle;
  readonly waterSsrRadiance: KernelGraphTextureHandle;
  readonly historyRead: KernelGraphTextureHandle;
  readonly isHistoryValid: () => boolean;
  readonly indirectBuf: KernelGraphBufferHandle;
  readonly tileListBuf: KernelGraphBufferHandle;
  readonly traceShader: ShaderProgramId;
  readonly invVpScratch: Float32Array;
  readonly isActive?: (() => boolean) | undefined;
  readonly deps?: KernelStandardPipelineRuntimeDeps | undefined;
}): Result<void, KernelError> {
  const {
    builder,
    preWaterHzb,
    isCompact,
    dgbuf,
    waterDepthView,
    sceneNoWaterDepthView,
    waterBackdrop,
    waterSsrRadiance,
    historyRead,
    isHistoryValid,
    indirectBuf,
    tileListBuf,
    traceShader,
    invVpScratch,
    isActive,
    deps,
  } = opts;
  const clearSsrRes = addWaterSsrClearPass(builder, waterSsrRadiance, isActive);
  if (!clearSsrRes.ok) return clearSsrRes;

  const hzbPyramidView = preWaterHzb.pyramidView;
  const temporalRead = dgbuf.temporal ?? waterBackdrop;
  const traceReads: KernelGraphTextureRef[] = [
    waterDepthView,
    sceneNoWaterDepthView,
    hzbPyramidView,
    dgbuf.normalPacked,
    waterBackdrop,
    temporalRead,
    historyRead,
    ...(isCompact ? [dgbuf.specular] : []),
  ];
  const viewUboF32 = new Float32Array(88);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const waterParamsF32 = new Float32Array(WATER_SLW_SSR_PARAMS_BYTES / 4);
  const waterParamsBytes = new Uint8Array(waterParamsF32.buffer);
  const prevVp = new Float32Array(16);
  const prevCamPos = new Float32Array(3);
  let hasPrevCamera = false;
  let traceBg: BindingSetId = 0 as BindingSetId;
  return builder.addComputePass('water-ssr-trace', {
    when: (frame) => !frame.compositeOnly && (isActive === undefined || isActive()),
    textureReads: traceReads,
    textureWrites: [waterSsrRadiance],
    bufferReads: [indirectBuf, tileListBuf],
    prepare(frame, res) {
      const { width: w, height: h } = resolveRenderScaledExtent(
        frame.width,
        frame.height,
        frame.renderScale,
        frame.fixedSceneScale,
      );
      const histValid = hasPrevCamera && isHistoryValid();
      const packSsr = deps?.slots?.get('ssr')?.packSsrViewUbo;
      if (packSsr !== undefined) {
        packSsr(
          viewUboF32,
          frame,
          invVpScratch,
          prevVp,
          prevCamPos,
          hasPrevCamera,
          histValid,
          w,
          h,
          1.0,
          0,
        );
      }
      waterParamsF32[0] = 1.0;
      waterParamsF32[1] = 1.0;
      waterParamsF32[2] = 0.0;
      waterParamsF32[3] = 0.0;
      waterParamsF32[4] = 0.5 / w;
      waterParamsF32[5] = 0.5 / h;
      waterParamsF32[6] = (w - 0.5) / w;
      waterParamsF32[7] = (h - 0.5) / h;
      waterParamsF32[8] = 1.0;
      waterParamsF32[9] = 1.0;
      waterParamsF32[10] = 0.0;
      waterParamsF32[11] = 0.0;
      waterParamsF32[12] = 0.5 / w;
      waterParamsF32[13] = 0.5 / h;
      waterParamsF32[14] = (w - 0.5) / w;
      waterParamsF32[15] = (h - 0.5) / h;
      waterParamsF32[16] = histValid ? 1.0 : 0.0;
      waterParamsF32[17] =
        frame.prevSceneColorPreExposureCorrection !== undefined &&
        Number.isFinite(frame.prevSceneColorPreExposureCorrection) &&
        frame.prevSceneColorPreExposureCorrection > 0
          ? frame.prevSceneColorPreExposureCorrection
          : 1.0;
      waterParamsF32[18] = 1.0;
      waterParamsF32[19] = dgbuf.temporal !== undefined ? 1.0 : 0.0;

      const uView = res.writeUniform(viewUboBytes);
      const uWater = res.writeUniform(waterParamsBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uView.offset, uView.length);
      b.bindUniformSlice(1, uWater.offset, uWater.length);
      res.bindTexture(b, 2, waterDepthView);
      res.bindTexture(b, 3, sceneNoWaterDepthView);
      res.bindTexture(b, 4, hzbPyramidView);
      res.bindTexture(b, 5, dgbuf.normalPacked);
      res.bindTexture(b, 6, waterBackdrop);
      res.bindTexture(b, 7, temporalRead);
      res.bindTexture(b, 8, historyRead);
      b.bindBuffer(9, res.buffer(tileListBuf));
      res.bindTexture(b, 10, waterSsrRadiance);
      if (isCompact) {
        res.bindTexture(b, 11, dgbuf.specular);
      }
      traceBg = b.finish();

      prevVp.set(frame.camera.viewProj);
      prevCamPos[0] = frame.camera.position[0];
      prevCamPos[1] = frame.camera.position[1];
      prevCamPos[2] = frame.camera.position[2];
      hasPrevCamera = true;
    },
    encode(pass, _frame, res) {
      if (traceBg === 0) return;
      pass.dispatchIndirect(traceShader, traceBg, res.buffer(indirectBuf), 0);
    },
  });
}

function addDeferredWaterTileClassifyPasses(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly isCompact: boolean;
  readonly dgbuf: NonNullable<StandardGraphTargets['deferredGbuffer']>;
  readonly slwShaders: KernelWaterSlwShaders;
  readonly slwBuffers: KernelWaterSlwTileBuffers;
}): Result<
  {
    readonly indirectBuf: KernelGraphBufferHandle;
    readonly tileListBuf: KernelGraphBufferHandle;
  },
  KernelError
> {
  const { builder, isCompact, dgbuf, slwShaders, slwBuffers } = opts;
  const indirectBufRes = builder.importBuffer(
    'water-slw-tile-indirect',
    () => slwBuffers.indirectArgsBuffer,
  );
  if (!indirectBufRes.ok) return indirectBufRes;
  const tileListBufRes = builder.importBuffer(
    'water-slw-tile-list',
    () => slwBuffers.tileListBuffer,
  );
  if (!tileListBufRes.ok) return tileListBufRes;
  const indirectBuf = indirectBufRes.value;
  const tileListBuf = tileListBufRes.value;
  let resetBg: BindingSetId = 0 as BindingSetId;
  const resetRes = builder.addComputePass('water-tile-reset', {
    when: (frame) => !frame.compositeOnly,
    bufferWrites: [indirectBuf],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      b.bindBuffer(0, res.buffer(indirectBuf));
      resetBg = b.finish();
    },
    encode(pass) {
      if (resetBg === 0) return;
      pass.dispatch(slwShaders.tileReset, resetBg, 0, 0, 1, 1, 1);
    },
  });
  if (!resetRes.ok) return resetRes;

  const gbufPrimary = isCompact ? dgbuf.specular : dgbuf.normalPacked;
  const classifyShader = isCompact ? slwShaders.tileClassifyCompact : slwShaders.tileClassifyFull;
  let classifyBg: BindingSetId = 0 as BindingSetId;
  const classifyRes = builder.addComputePass('water-tile-classify', {
    when: (frame) => !frame.compositeOnly,
    textureReads: [gbufPrimary],
    bufferWrites: [indirectBuf, tileListBuf],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      b.bindBuffer(0, res.buffer(indirectBuf));
      b.bindBuffer(1, res.buffer(tileListBuf));
      res.bindTexture(b, 2, gbufPrimary);
      classifyBg = b.finish();
    },
    encode(pass, frame) {
      if (classifyBg === 0) return;
      const { width: w, height: h } = resolveRenderScaledExtent(
        frame.width,
        frame.height,
        frame.renderScale,
        frame.fixedSceneScale,
      );
      pass.dispatch(classifyShader, classifyBg, 0, 0, Math.ceil(w / 8), Math.ceil(h / 8), 1);
    },
  });
  if (!classifyRes.ok) return classifyRes;
  return ok({ indirectBuf, tileListBuf });
}

function addDeferredWaterReflectionCompositePass(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly dgbuf: NonNullable<StandardGraphTargets['deferredGbuffer']>;
  readonly waterDepthView: KernelGraphTextureRef;
  readonly sceneNoWaterDepthView: KernelGraphTextureRef;
  readonly compositeReflTex: KernelGraphTextureHandle;
  readonly ssrFallbackTex?: KernelGraphTextureHandle | undefined;
  readonly ssrFallbackEnabled?: boolean | undefined;
  readonly compositeReflEnabled: boolean;
  readonly dynamicGiEnabled: boolean;
  readonly isDynamicGiActive?: (() => boolean) | undefined;
  readonly compShader: ShaderProgramId;
  readonly volFog3d?: KernelGraphTextureHandle | undefined;
  readonly invVpScratch: Float32Array;
  readonly deps?: KernelStandardPipelineRuntimeDeps | undefined;
}): Result<void, KernelError> {
  const {
    builder,
    topology,
    allocated,
    dgbuf,
    waterDepthView,
    sceneNoWaterDepthView,
    compositeReflTex,
    ssrFallbackTex,
    ssrFallbackEnabled = false,
    compositeReflEnabled,
    dynamicGiEnabled,
    isDynamicGiActive,
    compShader,
    volFog3d,
    invVpScratch,
    deps,
  } = opts;
  const compParamBuf = new ArrayBuffer(WATER_SLW_COMPOSITE_UBO_BYTES);
  const compParamF32 = new Float32Array(compParamBuf);
  const compParamU32 = new Uint32Array(compParamBuf);
  const compParamBytes = new Uint8Array(compParamBuf);
  const compReads: KernelGraphTextureRef[] = [
    dgbuf.normalPacked,
    dgbuf.specular,
    waterDepthView,
    sceneNoWaterDepthView,
    compositeReflTex,
    ...(ssrFallbackTex !== undefined && ssrFallbackTex !== compositeReflTex
      ? [ssrFallbackTex]
      : []),
    ...(volFog3d !== undefined ? [volFog3d] : []),
  ];
  let compBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('water-reflection-composite', {
    when: (frame) => !frame.compositeOnly,
    reads: compReads,
    colorAttachments: [
      { target: allocated.targets.currentColor, loadOp: 'load', storeOp: 'store' },
    ],
    prepare(frame, res) {
      const { width: w, height: h } = resolveRenderScaledExtent(
        frame.width,
        frame.height,
        frame.renderScale,
        frame.fixedSceneScale,
      );
      const activeDynamicGi = dynamicGiEnabled && (isDynamicGiActive?.() ?? true);
      const activeSsr =
        !activeDynamicGi && (ssrFallbackEnabled || (!dynamicGiEnabled && compositeReflEnabled));
      const activeCompositeRefl = activeDynamicGi || activeSsr;
      const activeReflTex = activeDynamicGi
        ? compositeReflTex
        : (ssrFallbackTex ?? compositeReflTex);
      const getMaxRough = allocated.targets.extraMeta.dynamicGiMaxReflectionRoughness as
        | (() => number)
        | undefined;
      packWaterSlwCompositeParams(
        compParamF32,
        compParamU32,
        invVpScratch,
        frame,
        w,
        h,
        topology.waterUnderwater === true,
        activeCompositeRefl,
        activeDynamicGi,
        volFog3d !== undefined,
        getMaxRough?.(),
        deps,
      );
      const u = res.writeUniform(compParamBytes);
      const envCubeId: TextureId =
        frame.envCubeTextureId !== undefined && frame.envCubeTextureId !== 0
          ? frame.envCubeTextureId
          : frame.defaultEnvCubeTexture;
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, dgbuf.normalPacked);
      res.bindTexture(b, 2, dgbuf.specular);
      res.bindTexture(b, 3, waterDepthView);
      res.bindTexture(b, 4, sceneNoWaterDepthView);
      res.bindTexture(b, 5, activeReflTex);
      b.bindTextureView(6, envCubeId, { dimension: 'cube' });
      b.bindSampler(7, frame.postSampler);
      if (volFog3d !== undefined) {
        res.bindTexture(b, 8, volFog3d);
      }
      compBg = b.finish();
    },
    encode(pass) {
      if (compBg === 0) return;
      pass.drawFullscreen(compShader, compBg);
    },
  });
}

function resolveWaterSlwScaledExtent(topology: KernelStandardGraphTopology): {
  readonly width: number;
  readonly height: number;
  readonly isScaled: boolean;
} {
  const scaled = resolveRenderScaledExtent(
    topology.surfaceWidth ?? 1,
    topology.surfaceHeight ?? 1,
    topology.renderScale,
    topology.fixedSceneScale,
  );
  return {
    width: Math.max(1, scaled.width),
    height: Math.max(1, scaled.height),
    isScaled: topology.renderScale !== undefined && topology.renderScale < 0.999,
  };
}

function addDeferredWaterSlwInnerColorPass(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly dgbuf: NonNullable<StandardGraphTargets['deferredGbuffer']>;
  readonly waterBackdrop: KernelGraphTextureHandle;
  readonly waterOpaqueDepth: KernelGraphTextureHandle;
  readonly slwQueues: readonly KernelCustomDeferredGbufferQueue[];
  readonly isCompact: boolean;
  readonly withTemporal: boolean;
  readonly compositeOnly: boolean;
}): Result<void, KernelError> {
  const {
    builder,
    topology,
    allocated,
    dgbuf,
    waterBackdrop,
    waterOpaqueDepth,
    slwQueues,
    isCompact,
    withTemporal,
    compositeOnly,
  } = opts;
  const depthHasStencil =
    topology.hasStencil === true || depthFormatHasStencil(allocated.mainDepth.format);
  const slwAttachId = isCompact ? (withTemporal ? 29 : 28) : withTemporal ? 31 : 30;
  const colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [
    { target: allocated.targets.currentColor, loadOp: 'load', storeOp: 'store' },
    { target: dgbuf.normalPacked, loadOp: 'load', storeOp: 'store' },
    { target: dgbuf.specular, loadOp: 'load', storeOp: 'store' },
    ...(withTemporal && dgbuf.temporal !== undefined
      ? [{ target: dgbuf.temporal, loadOp: 'load' as const, storeOp: 'store' as const }]
      : []),
  ];
  const shadowBackdrop = allocated.targets.extras.vsmProjectedShadow ?? allocated.contactMask;
  const innerReads: KernelGraphTextureHandle[] = [waterBackdrop, waterOpaqueDepth];
  for (const optTex of [
    allocated.shadowDepth,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    shadowBackdrop,
    allocated.targets.extras.dynamicGiHzbRaw,
    allocated.targets.extras.dynamicGiTranslucencyGi,
  ]) {
    if (optTex !== undefined && !innerReads.includes(optTex)) innerReads.push(optTex);
  }
  let slwExtraBg: BindingSetId | 0 = 0;
  return builder.addRasterPass('water-slw-inner-color', {
    when: compositeOnly
      ? () => false
      : (frame) => !frame.compositeOnly && shouldRenderWaterSlwPass(frame, true),
    reads: innerReads,
    colorAttachments,
    depthAttachment: {
      target: allocated.mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    prepare(frame, res) {
      const b = res.beginBindingSet();
      if (allocated.shadowDepth !== undefined) res.bindTexture(b, 0, allocated.shadowDepth);
      if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
      if (shadowBackdrop !== undefined) res.bindTexture(b, 2, shadowBackdrop);
      if (allocated.targets.extras.dynamicGiHzbRaw !== undefined) {
        res.bindTexture(b, 3, allocated.targets.extras.dynamicGiHzbRaw);
      }
      res.bindTexture(b, 4, waterBackdrop);
      if (allocated.targets.extras.dynamicGiTranslucencyGi !== undefined) {
        res.bindTexture(b, 5, allocated.targets.extras.dynamicGiTranslucencyGi);
      }
      slwExtraBg = b.finish();
    },
    encode(pass, frame) {
      const vp = frame.camera.viewport;
      if (vp !== undefined) pass.setViewport(vp[0], vp[1], vp[2], vp[3], 0, 1);
      const sc = frame.camera.scissor;
      if (sc !== undefined) pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
      if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
      const extraBindings = slwExtraBg !== 0 ? slwExtraBg : frame.shadowBindSet;
      const mask = frame.camera.cullMask ?? 0xffffffff;
      for (let i = 0; i < slwQueues.length; i++) {
        const entry = slwQueues[i];
        if (entry === undefined) continue;
        if (entry.skinned === true && frame.skinnedObjectCount <= 0) continue;
        const shaderId = selectSlwDeferredQueueShader(frame, entry, isCompact, withTemporal);
        if (shaderId === undefined) continue;
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_TRANSPARENT,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: entry.queue,
          queueMax: entry.queue,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          extraBindings,
          overrideShader: shaderId,
          passAttachmentId: slwAttachId,
        });
      }
    },
  });
}

interface DeferredWaterSsrPhaseResult {
  readonly ssrEnabled: boolean;
  readonly waterSsrRadiance: KernelGraphTextureHandle | undefined;
  readonly histHandles:
    | {
        readonly read: KernelGraphTextureHandle;
        readonly write: KernelGraphTextureHandle;
        readonly isHistoryValid: () => boolean;
      }
    | undefined;
}

function addDeferredWaterSsrPhase(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly dgbuf: NonNullable<StandardGraphTargets['deferredGbuffer']>;
  readonly waterOpaqueDepth: KernelGraphTextureHandle;
  readonly waterDepthView: KernelGraphTextureRef;
  readonly sceneNoWaterDepthView: KernelGraphTextureRef;
  readonly waterBackdrop: KernelGraphTextureHandle;
  readonly indirectBuf: KernelGraphBufferHandle;
  readonly tileListBuf: KernelGraphBufferHandle;
  readonly slwShaders: KernelWaterSlwShaders;
  readonly isCompact: boolean;
  readonly scaledWidth: number;
  readonly scaledHeight: number;
  readonly isScaled: boolean;
  readonly dynamicGiEnabled: boolean;
  readonly isDynamicGiActive?: (() => boolean) | undefined;
  readonly invVpScratch: Float32Array;
  readonly deps: KernelStandardPipelineRuntimeDeps;
}): Result<DeferredWaterSsrPhaseResult, KernelError> {
  const {
    builder,
    topology,
    allocated,
    dgbuf,
    waterOpaqueDepth,
    waterDepthView,
    sceneNoWaterDepthView,
    waterBackdrop,
    indirectBuf,
    tileListBuf,
    slwShaders,
    isCompact,
    scaledWidth,
    scaledHeight,
    isScaled,
    dynamicGiEnabled,
    isDynamicGiActive,
    invVpScratch,
    deps,
  } = opts;
  //when DynamicGi SLW reflections are dynamically
  // disabled (`reflectionsEnabled = false`), fall back to EReflectionsMethod::SSR at zero cost
  // while DynamicGi Reflections remain active.
  if (dynamicGiEnabled && isDynamicGiActive === undefined) {
    return ok({ ssrEnabled: false, waterSsrRadiance: undefined, histHandles: undefined });
  }
  const ssrActive =
    dynamicGiEnabled && isDynamicGiActive !== undefined ? () => !isDynamicGiActive() : undefined;
  const preWaterHzbRes = ensureWaterSlwPreWaterHzb(
    builder,
    allocated,
    waterOpaqueDepth,
    scaledWidth,
    scaledHeight,
    deps,
    ssrActive,
  );
  if (!preWaterHzbRes.ok) return preWaterHzbRes;
  const preWaterHzb = preWaterHzbRes.value;
  if (preWaterHzb === undefined) {
    return ok({ ssrEnabled: false, waterSsrRadiance: undefined, histHandles: undefined });
  }
  const ssrTexRes = builder.createTexture('water-ssr-radiance', {
    format: 'rgba16float',
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    ...(isScaled ? { width: scaledWidth, height: scaledHeight } : {}),
  });
  if (!ssrTexRes.ok) return ssrTexRes;
  const waterSsrRadiance = ssrTexRes.value;
  let histHandles: DeferredWaterSsrPhaseResult['histHandles'];
  const importHistory = deps.slots?.get('ssr')?.importForwardInlineSsrHistory;
  if (deps.historyPool !== undefined && importHistory !== undefined) {
    const histRes = importHistory(
      builder,
      deps.historyPool,
      topology.hdrFormat,
      'water-slw.ssr-color-history',
    );
    if (!histRes.ok) return histRes;
    histHandles = histRes.value;
  }
  const traceRes = addDeferredWaterSsrTracePass({
    builder,
    preWaterHzb,
    isCompact,
    dgbuf,
    waterDepthView,
    sceneNoWaterDepthView,
    waterBackdrop,
    waterSsrRadiance,
    historyRead: histHandles?.read ?? waterBackdrop,
    isHistoryValid: () => histHandles?.isHistoryValid() ?? false,
    indirectBuf,
    tileListBuf,
    traceShader: isCompact ? slwShaders.ssrTraceCompact : slwShaders.ssrTraceFull,
    invVpScratch,
    isActive: ssrActive,
    deps,
  });
  if (!traceRes.ok) return traceRes;
  return ok({ ssrEnabled: true, waterSsrRadiance, histHandles });
}

function addDeferredWaterPostSlwHzbPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  scaledWidth: number,
  scaledHeight: number,
  deps: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const addDepthPyramid = deps.slots?.get('hzb')?.addDepthPyramidPasses;
  if (
    topology.hasTransparent !== true ||
    allocated.targets.extras[SHARED_VIEW_HZB_EXTRA_KEY] === undefined ||
    deps.depthPyramidShaders === undefined ||
    addDepthPyramid === undefined
  ) {
    return ok(undefined);
  }
  const postHzbRes = addDepthPyramid(builder, {
    label: 'water-post-slw-hzb',
    depth: allocated.mainDepth,
    width: scaledWidth,
    height: scaledHeight,
    mipLevelLimit: FORWARD_INLINE_SSR_HZB_MIPS,
    supportsCompute: true,
    shaders: deps.depthPyramidShaders,
    targets: allocated.targets as MutableKernelPipelineTargets,
    when: (frame) => !frame.compositeOnly && shouldRenderStandardTransparentPass(frame),
  });
  if (!postHzbRes.ok) return postHzbRes;
  allocated.targets.setExtra(SHARED_VIEW_HZB_EXTRA_KEY, postHzbRes.value.texture);
  return ok(undefined);
}

function resolveWaterReflectionCompositeShader(
  slwShaders: KernelWaterSlwShaders,
  isCompact: boolean,
  hasVolFog3d: boolean,
): { readonly shader: ShaderProgramId; readonly useVolFog: boolean } {
  const volFogShader = isCompact
    ? slwShaders.reflectionCompositeCompactVolFog
    : slwShaders.reflectionCompositeFullVolFog;
  if (hasVolFog3d && volFogShader !== undefined && volFogShader !== 0) {
    return { shader: volFogShader, useVolFog: true };
  }
  return {
    shader: isCompact ? slwShaders.reflectionCompositeCompact : slwShaders.reflectionCompositeFull,
    useVolFog: false,
  };
}

function addOptionalWaterSsrHistoryCapture(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  allocated: StandardGraphTargets,
  slwShaders: KernelWaterSlwShaders,
  histHandles: DeferredWaterSsrPhaseResult['histHandles'],
  ssrEnabled: boolean,
  dynamicGiEnabled: boolean,
  isWaterSecActive?: () => boolean,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const capturePass = deps?.slots?.get('ssr')?.addSceneColorHistoryCapturePass;
  if (histHandles === undefined || !ssrEnabled || capturePass === undefined) return ok(undefined);
  return capturePass(builder, {
    label: 'water-ssr-scene-color-history',
    source: allocated.targets.currentColor,
    destination: histHandles.write,
    downsampleShader: slwShaders.hitColorDownsample,
    ...(dynamicGiEnabled && isWaterSecActive !== undefined
      ? { when: () => !isWaterSecActive() }
      : {}),
  });
}

function addDeferredWaterSlwPipelinePasses(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly waterBackdrop: KernelGraphTextureHandle;
  readonly waterOpaqueDepth: KernelGraphTextureHandle;
  readonly slwShaders: KernelWaterSlwShaders;
  readonly slwBuffers: KernelWaterSlwTileBuffers;
  readonly slwQueues: readonly KernelCustomDeferredGbufferQueue[];
  readonly compositeOnly: boolean;
  readonly deps: KernelStandardPipelineRuntimeDeps;
}): Result<void, KernelError> {
  const {
    builder,
    topology,
    allocated,
    waterBackdrop,
    waterOpaqueDepth,
    slwShaders,
    slwBuffers,
    slwQueues,
    compositeOnly,
    deps,
  } = opts;
  const dgbuf = allocated.deferredGbuffer;
  if (dgbuf === undefined) return ok(undefined);

  const isCompact = topology.compactGbuffer === true;
  const withTemporal =
    dgbuf.temporal !== undefined && slwQueueSupportsTemporal(slwQueues, isCompact);
  const { width: scaledW, height: scaledH, isScaled } = resolveWaterSlwScaledExtent(topology);

  // 1. Opaque SLW BasePass + Water GBuffer MRT (/5.9)
  const innerRes = addDeferredWaterSlwInnerColorPass({
    builder,
    topology,
    allocated,
    dgbuf,
    waterBackdrop,
    waterOpaqueDepth,
    slwQueues,
    isCompact,
    withTemporal,
    compositeOnly,
  });
  if (!innerRes.ok) return innerRes;

  // 1b. Optional DynamicGi HWRT SLW reflections reusing the rasterized Water GBuffer + mainDepth
  // directly (zero passes when DynamicGi disabled; zero redundant vs_slw prepass; supports Quadtree + Gerstner WPO).
  const waterSecRes = installOptionalDynamicGiSecondaryRefl(
    builder,
    allocated.targets,
    true,
    'slw',
    allocated.mainDepth,
    [2550, 2550],
    topology.renderScale,
    { normalPacked: dgbuf.normalPacked, specular: dgbuf.specular, isCompact },
  );
  if (!waterSecRes.ok) return waterSecRes;
  const waterSec = waterSecRes.value;

  // 2. Water 8x8 Tile Reset + Classify
  const tileRes = addDeferredWaterTileClassifyPasses({
    builder,
    isCompact,
    dgbuf,
    slwShaders,
    slwBuffers,
  });
  if (!tileRes.ok) return tileRes;
  const { indirectBuf, tileListBuf } = tileRes.value;

  const waterDepthView = builder.view(allocated.mainDepth, { aspect: 'depth-only' });
  const sceneNoWaterDepthView = builder.view(waterOpaqueDepth, { aspect: 'depth-only' });
  const dynamicGiEnabled = waterSec !== undefined;
  const invVpScratch = new Float32Array(16);

  // 3. Ensure Pre-Water Opaque HZB & Indirect Tiled Water HZB SSR Trace (skipped when DynamicGi HWRT drives SLW reflections)
  const ssrPhaseRes = addDeferredWaterSsrPhase({
    builder,
    topology,
    allocated,
    dgbuf,
    waterOpaqueDepth,
    waterDepthView,
    sceneNoWaterDepthView,
    waterBackdrop,
    indirectBuf,
    tileListBuf,
    slwShaders,
    isCompact,
    scaledWidth: scaledW,
    scaledHeight: scaledH,
    isScaled,
    dynamicGiEnabled,
    isDynamicGiActive: waterSec?.isActive,
    invVpScratch,
    deps,
  });
  if (!ssrPhaseRes.ok) return ssrPhaseRes;
  const { ssrEnabled, waterSsrRadiance, histHandles } = ssrPhaseRes.value;

  const compositeReflEnabled = dynamicGiEnabled || ssrEnabled;
  const compositeReflTex = waterSec?.reflTex ?? waterSsrRadiance ?? waterBackdrop;

  // 4. Water Reflection + 3D Volumetric Fog Composite onto hdrColor (/5.9)
  const volFog3d = allocated.targets.extras['volumetric-fog-integrated-3d'];
  const { shader: compShader, useVolFog } = resolveWaterReflectionCompositeShader(
    slwShaders,
    isCompact,
    volFog3d !== undefined,
  );
  const compRes = addDeferredWaterReflectionCompositePass({
    builder,
    topology,
    allocated,
    dgbuf,
    waterDepthView,
    sceneNoWaterDepthView,
    compositeReflTex,
    ssrFallbackTex: waterSsrRadiance,
    ssrFallbackEnabled: ssrEnabled,
    compositeReflEnabled,
    dynamicGiEnabled,
    isDynamicGiActive: waterSec?.isActive,
    compShader,
    ...(useVolFog ? { volFog3d } : {}),
    invVpScratch,
    deps,
  });
  if (!compRes.ok) return compRes;

  const snapHistRes = addOptionalWaterSsrHistoryCapture(
    builder,
    allocated,
    slwShaders,
    histHandles,
    ssrEnabled,
    dynamicGiEnabled,
    waterSec?.isActive,
    deps,
  );
  if (!snapHistRes.ok) return snapHistRes;

  // 5. Post-SLW HZB Rebuild for downstream transparent/particle passes
  return addDeferredWaterPostSlwHzbPass(builder, topology, allocated, scaledW, scaledH, deps);
}

function ensureWaterSlwBackdrop(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
  pairedMediumBackdrop: KernelGraphTextureHandle | undefined,
): Result<KernelGraphTextureHandle, KernelError> {
  const existing = pairedMediumBackdrop ?? allocated.opaqueColorSnapshot;
  if (existing !== undefined) return ok(existing);
  const backdropRes = builder.createTexture('water-slw-backdrop', {
    format: allocated.hdrColor.format,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    ...resolveInternalSceneSizeDesc(topology),
  });
  if (!backdropRes.ok) return backdropRes;
  const copyRes = builder.addCopyTexturePass('water-slw-backdrop-copy', {
    source: isMsaa ? allocated.hdrColor : allocated.targets.currentColor,
    destination: backdropRes.value,
  });
  if (!copyRes.ok) return copyRes;
  return ok(backdropRes.value);
}

interface DeferredWaterSlwContext {
  readonly slwShaders: KernelWaterSlwShaders;
  readonly slwBuffers: KernelWaterSlwTileBuffers;
  readonly slwQueues: readonly KernelCustomDeferredGbufferQueue[];
  readonly deps: KernelStandardPipelineRuntimeDeps;
}

function resolveDeferredWaterSlwContext(
  allocated: StandardGraphTargets,
  deps: KernelStandardPipelineRuntimeDeps | undefined,
): DeferredWaterSlwContext | undefined {
  if (
    allocated.deferredGbuffer === undefined ||
    deps?.waterSlwShaders === undefined ||
    deps.waterSlwBuffers === undefined ||
    deps.slwDeferredQueues === undefined ||
    deps.slwDeferredQueues.length === 0
  ) {
    return undefined;
  }
  return {
    slwShaders: deps.waterSlwShaders,
    slwBuffers: deps.waterSlwBuffers,
    slwQueues: deps.slwDeferredQueues,
    deps,
  };
}

function copyWaterSlwDepth(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<KernelGraphTextureHandle, KernelError> {
  const { width, height, isScaled } = resolveWaterSlwScaledExtent(topology);
  const depth = builder.createTexture('water-slw-opaque-depth', {
    format: 'depth32float',
    ...(isScaled ? { width, height } : {}),
  });
  if (!depth.ok) return depth;
  const copied = addDepthResolvePass(
    builder,
    allocated.mainDepth,
    depth.value,
    'water-slw-depth-copy',
    isMsaa,
    {
      compositeOnly: topology.compositeOnly === true,
    },
  );
  return copied.ok ? depth : copied;
}

function bindForwardWaterSlwExtraSet(
  res: Parameters<
    NonNullable<
      Parameters<
        KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
      >[1]['prepare']
    >
  >[1],
  frame: KernelStandardPipelineFrame,
  shadowDepth: KernelGraphTextureHandle | undefined,
  fwdSlot2Tex: KernelGraphTextureHandle | undefined,
  fwdHzb: KernelGraphTextureHandle | undefined,
  fwdSlot4Tex: KernelGraphTextureHandle,
  fwdDynamicGiGi: KernelGraphTextureHandle | undefined,
  fwdVolFog3d: KernelGraphTextureHandle | undefined,
): BindingSetId {
  const b = res.beginBindingSet();
  if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
  if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
  if (fwdSlot2Tex !== undefined) res.bindTexture(b, 2, fwdSlot2Tex);
  if (fwdHzb !== undefined) res.bindTexture(b, 3, fwdHzb);
  res.bindTexture(b, 4, fwdSlot4Tex);
  if (fwdDynamicGiGi !== undefined) res.bindTexture(b, 5, fwdDynamicGiGi);
  if (fwdVolFog3d !== undefined) res.bindTexture(b, 9, fwdVolFog3d);
  return b.finish();
}

function encodeForwardWaterSlwDraw(
  pass: Parameters<
    Parameters<
      KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
    >[1]['encode']
  >[0],
  frame: KernelStandardPipelineFrame,
  fwdSlwViewOffset: number,
  fwdSlwViewLength: number,
  fwdSlwExtraBg: BindingSetId | 0,
): void {
  const vp = frame.camera.viewport;
  if (vp !== undefined) pass.setViewport(vp[0], vp[1], vp[2], vp[3], 0, 1);
  const sc = frame.camera.scissor;
  if (sc !== undefined) pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
  if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
  pass.drawRenderers({
    cullId: frame.mainCullId,
    passTag: PASS_TAG_FORWARD_TRANSPARENT,
    sortMode: SORT_FRONT_TO_BACK,
    drawFlags: DRAW_FLAG_INSTANCING,
    queueMin: 2550,
    queueMax: 2550,
    layerMask: frame.camera.cullMask ?? 0xffffffff,
    viewUniformOffset: fwdSlwViewLength > 0 ? fwdSlwViewOffset : frame.viewUniformOffset,
    viewUniformLength: fwdSlwViewLength > 0 ? fwdSlwViewLength : frame.viewUniformLength,
    extraBindings: fwdSlwExtraBg !== 0 ? fwdSlwExtraBg : frame.shadowBindSet,
    ...(frame.overrideShaderId !== 0 ? { overrideShader: frame.overrideShaderId } : {}),
    passAttachmentId: 2,
  });
}

function addForwardWaterSlwPass(opts: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly isMsaa: boolean;
  readonly compositeOnly: boolean;
  readonly forwardScreenSurface: KernelGraphTextureHandle | undefined;
  readonly forwardHzb: KernelGraphTextureHandle | undefined;
  readonly waterBackdrop: KernelGraphTextureHandle;
  readonly deps: KernelStandardPipelineRuntimeDeps | undefined;
}): Result<void, KernelError> {
  const {
    builder,
    topology,
    allocated,
    isMsaa,
    compositeOnly,
    forwardScreenSurface,
    forwardHzb,
    waterBackdrop,
    deps,
  } = opts;
  const waterTargets =
    allocated.sceneColorTargets.length > 1 || isMsaa
      ? allocated.sceneColorTargets
      : [allocated.targets.currentColor];
  const waterResolve = isMsaa ? allocated.resolveColorTargets : undefined;
  const hasImportedColor =
    topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
  const depthHasStencil =
    topology.hasStencil === true || depthFormatHasStencil(allocated.mainDepth.format);
  const allowLegacySlwSecRefl = !isMsaa && (deps?.slwDeferredQueues?.length ?? 0) === 0;
  const waterSecRes = installOptionalDynamicGiSecondaryRefl(
    builder,
    allocated.targets,
    allowLegacySlwSecRefl,
    'slw',
    allocated.mainDepth,
    [2550, 2550],
    topology.renderScale,
  );
  if (!waterSecRes.ok) return waterSecRes;
  const waterSec = waterSecRes.value;
  const isDynamicGiReflActive = allocated.targets.extraMeta?.dynamicGiReflectionsActive as
    | (() => boolean)
    | undefined;
  const fallbackFwdHzb = forwardHzb ?? allocated.targets.extras.dynamicGiHzbRaw;
  const fallbackSlot2Tex = resolveForwardSlwContactMask(
    topology,
    forwardScreenSurface,
    allocated.contactMask,
  );
  const fwdDynamicGiGi = allocated.targets.extras.dynamicGiTranslucencyGi;
  const fwdVolFog3d = allocated.targets.extras['volumetric-fog-integrated-3d'];
  const fwdReads = collectForwardSlwReads(waterBackdrop, [
    allocated.opaqueDepthSnapshot,
    allocated.opaqueColorSnapshot,
    allocated.shadowDepth,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    fallbackSlot2Tex,
    fallbackFwdHzb,
    waterSec?.frontDepthTex,
    waterSec?.reflTex,
    fwdDynamicGiGi,
    fwdVolFog3d,
  ]);
  const fwdSlwViewBuf = new ArrayBuffer(FORWARD_SLW_VIEW_UNIFORM_BYTES);
  const fwdSlwViewBytes = new Uint8Array(fwdSlwViewBuf);
  const fwdSlwViewF32 = new Float32Array(fwdSlwViewBuf);
  const fwdSlwViewU32 = new Uint32Array(fwdSlwViewBuf);
  let fwdSlwExtraBg: BindingSetId | 0 = 0;
  let fwdSlwViewOffset = 0;
  let fwdSlwViewLength = 0;
  const waterRes = builder.addRasterPass('water-slw-inner-color', {
    ...(compositeOnly
      ? { when: () => false }
      : !isMsaa
        ? { when: (frame) => !frame.compositeOnly && shouldRenderWaterSlwPass(frame, true) }
        : {}),
    reads: fwdReads,
    colorAttachments: waterTargets.map((target, idx) => {
      const resolveTarget = waterResolve?.[idx];
      return {
        target,
        ...(resolveTarget !== undefined ? { resolveTarget } : {}),
        ...(hasImportedColor
          ? {
              arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer,
              mipLevel: (frame: KernelStandardPipelineFrame) => frame.outputColorMipLevel,
            }
          : {}),
        loadOp: 'load' as const,
        storeOp: resolveTarget !== undefined ? ('auto' as const) : ('store' as const),
      };
    }),
    depthAttachment: {
      target: allocated.mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(depthHasStencil
        ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
        : {}),
    },
    prepare(frame, res) {
      const activeWaterSec =
        waterSec !== undefined && isDynamicGiReflActive?.() !== false ? waterSec : undefined;
      fwdSlwExtraBg = bindForwardWaterSlwExtraSet(
        res,
        frame,
        allocated.shadowDepth,
        activeWaterSec !== undefined ? waterBackdrop : fallbackSlot2Tex,
        activeWaterSec?.frontDepthTex ?? fallbackFwdHzb,
        activeWaterSec?.reflTex ?? waterBackdrop,
        fwdDynamicGiGi,
        fwdVolFog3d,
      );

      fwdSlwViewOffset = 0;
      fwdSlwViewLength = 0;
      const uniformSlice = (res as FrameResourcesWithUniformSlice).recorder?.uniformDataSlice;
      if (
        uniformSlice !== undefined &&
        frame.viewUniformLength >= FORWARD_SLW_VIEW_UNIFORM_BYTES &&
        frame.viewUniformOffset + FORWARD_SLW_VIEW_UNIFORM_BYTES <= uniformSlice.byteLength
      ) {
        patchForwardSlwViewUniform(
          fwdSlwViewBytes,
          fwdSlwViewF32,
          fwdSlwViewU32,
          uniformSlice,
          frame.viewUniformOffset,
          fwdDynamicGiGi !== undefined,
          activeWaterSec !== undefined,
        );
        const slwView = res.writeUniform(fwdSlwViewBytes);
        fwdSlwViewOffset = slwView.offset;
        fwdSlwViewLength = slwView.length;
      }
    },
    encode(pass, frame) {
      encodeForwardWaterSlwDraw(pass, frame, fwdSlwViewOffset, fwdSlwViewLength, fwdSlwExtraBg);
    },
  });
  if (!waterRes.ok) return waterRes;
  if (isMsaa) {
    allocated.targets.setCurrentColor(allocated.hdrColor);
    //. A prepass resolve still contains
    // only opaque geometry. Direct cloud tracing reads the post-SLW resolve.
    if (!topology.waterUnderwater && allocated.targets.resolvedDepth) {
      return addDepthResolvePass(
        builder,
        allocated.mainDepth,
        allocated.targets.resolvedDepth,
        'water-slw-depth-resolve',
        true,
        { compositeOnly },
      );
    }
  }
  return ok(undefined);
}

export function buildStandardShadowAndSkyPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  deps?: { readonly slots?: RenderPluginSlotRegistry | undefined },
): Result<void, KernelError> {
  if (topology.clusterLod === true) {
    const addSelect = deps?.slots?.get('cluster-lod')?.addSelectPass;
    if (addSelect !== undefined) {
      const clSel = addSelect(
        builder,
        allocated.targets,
        topology.clusterLodProfileMain,
        topology.clusterLodSplitCut,
      );
      if (!clSel.ok) return clSel;
    }
  }
  const preShadow = runFeatureStages(builder, features, allocated.targets, ['before-shadow']);
  if (!preShadow.ok) return preShadow;
  const csmSlot = deps?.slots?.get('csm-shadow');
  if (csmSlot !== undefined) {
    const sh = csmSlot.addTypedShadowPasses(builder, topology, {
      csmShadowDepth: allocated.csmShadowDepth,
      staticCsmShadowDepth: allocated.staticShadowDepth,
      spotShadowDepth: allocated.spotShadowDepth,
      pointShadowDepth: allocated.pointShadowDepth,
    });
    if (!sh.ok) return sh;
  }
  const mid = runFeatureStages(builder, features, allocated.targets, [
    'after-shadow',
    'environment',
  ]);
  if (!mid.ok) return mid;
  // In Deferred, emit Sky/Background before `standard-gbuffer` (hdrColor starts with sky).
  // In Forward, Sky/Background is emitted immediately before `standard-forward-opaque` inside
  // `buildStandardGeometryPhase` sharing `mainDepth` + `storeOp: 'auto'` so sky + opaque +
  // transparent merge into ONE GPU render pass.
  if (allocated.deferredGbuffer !== undefined && topology.directOutputMergedPass !== true) {
    const skyTarget = allocated.hdrColor;
    const directOutput =
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
    if (topology.hasBackgroundTexture) {
      const bg = addBackgroundTexturePass(builder, skyTarget, directOutput, {
        compositeOnly: topology.compositeOnly === true,
      });
      if (!bg.ok) return bg;
    } else if (topology.hasSkybox) {
      const sky = addSkyboxPass(builder, skyTarget, directOutput, {
        compositeOnly: topology.compositeOnly === true,
      });
      if (!sky.ok) return sky;
    }
  }
  return runFeatureStages(builder, features, allocated.targets, ['before-scene', 'before-opaque']);
}

export function addGeometryPostSubpasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (isMsaa && allocated.externalDepth !== undefined) {
    const extSrc = topology.supportsScene4Bgl
      ? allocated.mainDepth
      : (allocated.targets.resolvedDepth ?? allocated.mainDepth);
    const extSrcIsMsaa = extSrc === allocated.mainDepth;
    if (topology.supportsScene4Bgl || !extSrcIsMsaa) {
      const resolveDepth = addDepthResolvePass(
        builder,
        extSrc,
        allocated.externalDepth,
        'standard-external-depth-resolve',
        extSrcIsMsaa,
        { compositeOnly: topology.compositeOnly === true },
      );
      if (!resolveDepth.ok) return resolveDepth;
    }
  }
  return ok(undefined);
}

function addMediumMsaaPairedResolves(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  allocated: StandardGraphTargets,
): Result<KernelGraphTextureHandle, KernelError> {
  const msaaColor = allocated.msaaColor;
  if (msaaColor === undefined) {
    return kernelErr(
      'kernel-pass-resource-conflict',
      'standard-graph.addMediumMsaaPairedResolves',
      'allocated msaaColor target',
      'addMediumMsaaPairedResolves requires msaaColor target',
    );
  }
  const depthView = builder.view(allocated.mainDepth, { aspect: 'depth-only' });
  const opaqueColorRes = builder.createTexture('single-layer-medium-opaque-color', {
    format: allocated.hdrColor.format,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    fullMipChain: true,
  });
  if (!opaqueColorRes.ok) return opaqueColorRes;
  const opaqueDepthR32Res = builder.createTexture('single-layer-medium-opaque-depth', {
    format: 'r32float',
  });
  if (!opaqueDepthR32Res.ok) return opaqueDepthR32Res;

  let opaqueBg = 0;
  const depthSnap = allocated.opaqueDepthSnapshot;
  const hasDepthSnap = depthSnap !== undefined;
  const opaqueResolveRes = builder.addRasterPass('single-layer-medium-opaque-resolve', {
    when: (frame) => !frame.compositeOnly,
    reads: [msaaColor, depthView],
    colorAttachments: [
      {
        target: opaqueColorRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
      {
        target: opaqueDepthR32Res.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    ...(depthSnap !== undefined
      ? {
          depthAttachment: {
            target: depthSnap,
            loadOp: 'clear' as const,
            storeOp: 'store' as const,
            clearDepth: 0.0,
          },
        }
      : {}),
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, msaaColor);
      res.bindTexture(b, 1, depthView);
      opaqueBg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(
        hasDepthSnap
          ? frame.shaders.mediumMsaaPairedResolveWithDepth
          : frame.shaders.mediumMsaaPairedResolve,
        opaqueBg as BindingSetId,
      );
    },
  });
  if (!opaqueResolveRes.ok) return opaqueResolveRes;

  return ok(opaqueColorRes.value);
}

export function addOptionalOpaqueSnapshots(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  let pairedMediumBackdrop: KernelGraphTextureHandle | undefined;
  if (
    topology.hasSingleLayerMedium === true &&
    topology.supportsScene4Bgl &&
    isMsaa &&
    allocated.msaaColor !== undefined
  ) {
    const pairedRes = addMediumMsaaPairedResolves(builder, allocated);
    if (!pairedRes.ok) return pairedRes;
    pairedMediumBackdrop = pairedRes.value;
  } else if (allocated.opaqueDepthSnapshot !== undefined) {
    const snapSource = allocated.targets.resolvedDepth ?? allocated.mainDepth;
    const snapIsMsaa = snapSource === allocated.mainDepth && isMsaa;
    if (topology.supportsScene4Bgl || !snapIsMsaa) {
      const snapRes = addDepthResolvePass(
        builder,
        snapSource,
        allocated.opaqueDepthSnapshot,
        'standard-opaque-depth-snapshot',
        snapIsMsaa,
        { compositeOnly: topology.compositeOnly === true },
      );
      if (!snapRes.ok) return snapRes;
    }
  }
  if (allocated.opaqueColorSnapshot !== undefined) {
    const copyCol = builder.addCopyTexturePass('standard-opaque-color-snapshot', {
      source:
        pairedMediumBackdrop ?? (isMsaa ? allocated.hdrColor : allocated.targets.currentColor),
      destination: allocated.opaqueColorSnapshot,
    });
    if (!copyCol.ok) return copyCol;
  }
  return ok(pairedMediumBackdrop);
}

export function addOptionalOcclusionRetest(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (isMsaa || !hasActiveStageFeature(features, ['after-opaque-visible'])) return ok(undefined);
  const visible = runFeatureStages(builder, features, allocated.targets, ['after-opaque-visible']);
  if (!visible.ok) return visible;
  return addOpaqueScenePass(
    builder,
    allocated.sceneColorTargets,
    undefined,
    true,
    allocated.mainDepth,
    allocated.shadowDepth,
    false,
    topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
    topology.hasExternalDepthTarget === true,
    false,
    topology.hasStencil === true,
    allocated.contactMask,
    allocated.targets.extras['light-function-atlas'],
    false,
    allocated.forwardHzb,
    allocated.ssrHistoryRead,
    allocated.forwardSsaoMask,
    false,
    true,
  );
}

export function addForwardBackgroundPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  opaqueResolve: readonly KernelGraphTextureHandle[] | undefined,
  isMsaa: boolean,
  mainDepthSeeded: boolean,
  compositeOnly: boolean,
): Result<boolean, KernelError> {
  if (topology.hasBackgroundTexture !== true && !topology.hasSkybox) return ok(false);
  const skyTarget = allocated.msaaColor ?? allocated.hdrColor;
  const directOutput =
    topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
  const canShareDepthWithSky = !(topology.hasExternalDepthTarget === true && !isMsaa);
  const skyOptions = {
    resolveTarget: opaqueResolve?.[0],
    ...(canShareDepthWithSky
      ? {
          mainDepth: allocated.mainDepth,
          depthLoadOp: (mainDepthSeeded ? 'load' : 'clear') as GPULoadOp,
        }
      : {}),
    compositeOnly,
  };
  if (topology.hasBackgroundTexture === true) {
    const bg = addBackgroundTexturePass(builder, skyTarget, directOutput, skyOptions);
    if (!bg.ok) return bg;
  } else if (topology.hasSkybox) {
    const sky = addSkyboxPass(builder, skyTarget, directOutput, skyOptions);
    if (!sky.ok) return sky;
  }
  return ok(canShareDepthWithSky);
}

function resolveDebugOverlayDepth(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
): Result<KernelGraphTextureHandle, KernelError> {
  const isMsaa = allocated.msaaColor !== undefined;
  const scaled =
    (!topology.directTargetOutput || allocated.directUsesTransientSceneColor) &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999;
  if (!scaled && (!isMsaa || allocated.targets.resolvedDepth !== undefined)) {
    return ok(allocated.targets.resolvedDepth ?? allocated.mainDepth);
  }
  const srcDepth = allocated.targets.resolvedDepth ?? allocated.mainDepth;
  const srcIsMsaa = srcDepth === allocated.mainDepth && isMsaa;
  if (!topology.supportsScene4Bgl && srcIsMsaa) {
    return ok(allocated.mainDepth);
  }
  const fullDepthRes = builder.createTexture('standard-debug-lines-depth', {
    format: 'depth32float',
  });
  if (!fullDepthRes.ok) return fullDepthRes;
  const res = addDepthResolvePass(
    builder,
    srcDepth,
    fullDepthRes.value,
    'standard-debug-lines-depth-resolve',
    srcIsMsaa,
    { compositeOnly: topology.compositeOnly === true },
  );
  if (!res.ok) return res;
  return ok(fullDepthRes.value);
}

function addStandardPresentFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  debugLinesHandled = false,
): Result<void, KernelError> {
  if (topology.hasDebugLines && !debugLinesHandled) {
    const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
    if (!debugDepthRes.ok) return debugDepthRes;
    const dbg = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasUiOverlay: false },
      allocated.outputTarget,
      debugDepthRes.value,
      allocated.outputTarget,
    );
    if (!dbg.ok) return dbg;
  }
  if (!topology.hasExternalOutputTarget) {
    if (topology.hasUiOverlay) {
      const ui = addDebugAndUiOverlayPasses(
        builder,
        { ...topology, hasDebugLines: false },
        allocated.hdrColor,
        allocated.mainDepth,
        allocated.outputTarget,
      );
      if (!ui.ok) return ui;
    }

    const prePresent = runFeatureStages(builder, features, allocated.targets, ['before-present']);
    if (!prePresent.ok) return prePresent;
  }

  if (topology.hasReadback) {
    return builder.addReadbackPass('standard-readback', {
      source: allocated.outputTarget,
      ticketId: (frame) => frame.readbackTicketId ?? 0,
      mipLevel: (frame) => frame.outputColorMipLevel,
      arrayLayer: (frame) => frame.outputColorLayer,
    });
  }
  return ok(undefined);
}

function addDirectReadbackPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  outputTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: outputTarget,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;
  if (topology.hasLdrReadback === true) {
    const ldrRb = builder.addReadbackPass('standard-ldr-readback', {
      source: outputTarget,
      ticketId: (frame) => frame.ldrReadbackTicketId ?? 0,
    });
    if (!ldrRb.ok) return ldrRb;
  }
  if (topology.hasReadback) {
    return builder.addReadbackPass('standard-readback', {
      source: outputTarget,
      ticketId: (frame) => frame.readbackTicketId ?? 0,
      mipLevel: (frame) => frame.outputColorMipLevel,
      arrayLayer: (frame) => frame.outputColorLayer,
    });
  }
  return ok(undefined);
}

function addSnapshotCopyPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  preTonemapHdr: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const count = topology.snapshotCopyCount ?? 0;
  for (let i = 0; i < count; i++) {
    const idx = i;
    const dst = builder.importTexture(
      `standard-snapshot-dst-${idx}`,
      { format: topology.hdrFormat },
      (frame) => (frame.snapshotCopies?.[idx]?.dstTextureId ?? 0) as TextureOrTempId,
    );
    if (!dst.ok) return dst;
    const cp = builder.addCopyTexturePass(`standard-snapshot-copy-${idx}`, {
      source: preTonemapHdr,
      destination: dst.value,
      width: (frame) => frame.snapshotCopies?.[idx]?.width ?? 1,
      height: (frame) => frame.snapshotCopies?.[idx]?.height ?? 1,
      origin: (frame) => frame.snapshotCopies?.[idx],
    });
    if (!cp.ok) return cp;
  }
  return ok(undefined);
}

function addExtraReadbackPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<void, KernelError> {
  const formats = topology.extraReadbackFormats;
  if (formats === undefined || formats.length === 0) return ok(undefined);
  for (let i = 0; i < formats.length; i++) {
    const idx = i;
    const src = builder.importTexture(
      `standard-extra-readback-src-${idx}`,
      { format: formats[idx] ?? 'rgba8unorm' },
      (frame) => (frame.extraReadbacks?.[idx]?.textureId ?? 0) as TextureOrTempId,
    );
    if (!src.ok) return src;
    const rb = builder.addReadbackPass(`standard-extra-readback-${idx}`, {
      source: src.value,
      ticketId: (frame) => frame.extraReadbacks?.[idx]?.ticketId ?? 0,
      mipLevel: (frame) => frame.extraReadbacks?.[idx]?.mipLevel ?? 0,
      arrayLayer: (frame) => frame.extraReadbacks?.[idx]?.arrayLayer ?? 0,
    });
    if (!rb.ok) return rb;
  }
  return ok(undefined);
}

function runBeforePostAndMotionBlur(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const deferredGtaoFeature =
    topology.deferredGtao === true && allocated.deferredGbuffer?.screenAo !== undefined
      ? features.find((f) => f.enabled !== false && f.name === 'kernel.gtao')
      : undefined;
  const beforePostPool = filterExcludedFeatures(features, [deferredGtaoFeature]);
  if (topology.hasMotionBlur !== true) {
    return runFeatureStages(builder, beforePostPool, allocated.targets, ['before-post']);
  }
  const isPreMotionBlur = (f: KernelRenderFeature<KernelStandardPipelineFrame>) =>
    f.stage === 'before-post' &&
    (f.name === 'kernel.gtao' ||
      f.name === 'kernel.ssgi' ||
      f.name === 'kernel.taa' ||
      f.name === 'kernel.temporalUpscaler');
  const preMbFeatures = beforePostPool.filter(isPreMotionBlur);
  const postMbFeatures = beforePostPool.filter(
    (f) => f.stage === 'before-post' && !isPreMotionBlur(f),
  );
  const preMbRes = runFeatureStages(builder, preMbFeatures, allocated.targets, ['before-post']);
  if (!preMbRes.ok) return preMbRes;
  const mbDepth = allocated.targets.resolvedDepth ?? allocated.mainDepth;
  const mbUseMsaaDepth = mbDepth === allocated.mainDepth && topology.sampleCount === 4;
  const addMbPass = deps?.slots?.get('motion-blur')?.addPass;
  const mbRes =
    addMbPass !== undefined
      ? addMbPass(
          builder,
          allocated.targets,
          mbDepth,
          topology.hdrFormat,
          mbUseMsaaDepth,
          topology.supportsCompute ?? topology.supportsScene4Bgl,
          {
            supportsStorageTexture: topology.supportsStorageTexture,
            rg16floatRenderable: topology.rg16floatRenderable,
          },
        )
      : ok(undefined);
  if (!mbRes.ok) return mbRes;
  return runFeatureStages(builder, postMbFeatures, allocated.targets, ['before-post']);
}

function buildPostGlareOrBloomInputs(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  postHalf: KernelGraphTextureHandle | undefined,
  bloomHalf = postHalf,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  let bloomTopMip: KernelGraphTextureHandle | undefined;
  if (topology.bloomEnabled) {
    const bloomRes = addStandardBloomV2Passes(builder, topology, allocated.targets, bloomHalf);
    if (!bloomRes.ok) return bloomRes;
    bloomTopMip = bloomRes.value;
  }
  const addFlare = deps?.slots?.get('bloom')?.addLensFlarePasses;
  if (topology.hasLensFlare === true && postHalf !== undefined && addFlare !== undefined) {
    const surfW = Math.max(1, topology.surfaceWidth ?? 1);
    const surfH = Math.max(1, topology.surfaceHeight ?? 1);
    return addFlare(builder, postHalf, topology.hdrFormat, bloomTopMip, surfW, surfH);
  }
  return ok(bloomTopMip);
}

export function buildDirectPostAndPresentPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  outputStages: readonly KernelRenderFeatureStage[],
): Result<void, KernelError> {
  if (
    allocated.targets.currentColor.id !== allocated.outputTarget.id &&
    !hasFusedBeforePresentFeature(features, topology)
  ) {
    if (topology.planarDepthPrefilter === true) {
      const prefilterDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
      if (!prefilterDepthRes.ok) return prefilterDepthRes;
      const prefilter = addPlanarDepthPrefilterPass(
        builder,
        allocated.targets.currentColor,
        prefilterDepthRes.value,
        allocated.outputTarget,
      );
      if (!prefilter.ok) return prefilter;
    } else {
      const blit = addPresentBlitPass(
        builder,
        allocated.targets.currentColor,
        allocated.outputTarget,
      );
      if (!blit.ok) return blit;
    }
    allocated.targets.setCurrentColor(allocated.outputTarget);
  }
  if (topology.hasDebugLines) {
    const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
    if (!debugDepthRes.ok) return debugDepthRes;
    const dbg = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasUiOverlay: false },
      allocated.outputTarget,
      debugDepthRes.value,
      allocated.outputTarget,
    );
    if (!dbg.ok) return dbg;
  }
  const afterPost = runFeatureStages(builder, features, allocated.targets, outputStages);
  if (!afterPost.ok) return afterPost;
  return addDirectReadbackPasses(builder, topology, allocated.outputTarget);
}

function runTonemapAndPostStages(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareOrBloomTex: KernelGraphTextureHandle | undefined,
): Result<boolean, KernelError> {
  if (hasTonemapReplacingPostFeature(features, topology) && glareOrBloomTex === undefined) {
    const covRes = ensurePostProcessCoveragePass(builder, features, allocated);
    if (!covRes.ok) return covRes;
    const postStages = runFeatureStages(builder, features, allocated.targets, [
      'post',
      'after-tonemap',
    ]);
    if (!postStages.ok) return postStages;
    const blitRes = finishRemainingPostAndBlit(builder, topology, allocated, features);
    return blitRes.ok ? ok(false) : blitRes;
  }
  const v2Res = addStandardOutputV2Phase(
    builder,
    topology,
    features,
    allocated,
    preTonemapHdr,
    glareOrBloomTex,
    (target) => {
      const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
      if (!debugDepthRes.ok) return debugDepthRes;
      return addDebugAndUiOverlayPasses(
        builder,
        { ...topology, hasUiOverlay: false },
        target,
        debugDepthRes.value,
        target,
      );
    },
  );
  if (!v2Res.ok) return v2Res;
  const remaining = v2Res.value.remainingPostFeatures;
  if (remaining.length > 0) {
    const covRes = ensurePostProcessCoveragePass(builder, remaining, allocated);
    if (!covRes.ok) return covRes;
    const postStages = runFeatureStages(builder, remaining, allocated.targets, [
      'post',
      'after-tonemap',
    ]);
    if (!postStages.ok) return postStages;
  }
  const blitRes = finishRemainingPostAndBlit(builder, topology, allocated, features);
  return blitRes.ok ? ok(v2Res.value.debugLinesHandled) : blitRes;
}

export function buildStandardPostAndPresentPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const outputStages: readonly KernelRenderFeatureStage[] = topology.hasExternalOutputTarget
    ? ['after-post']
    : ['after-post', 'before-present'];
  if (topology.directTargetOutput === true) {
    return buildDirectPostAndPresentPhase(builder, topology, features, allocated, outputStages);
  }

  const prePostRes = runBeforePostAndMotionBlur(builder, topology, features, allocated, deps);
  if (!prePostRes.ok) return prePostRes;

  // Wave C: single shared `post-scene-color-half` before Auto-Exposure, Bloom, and LensFlare.
  const halfRes = ensureSharedPostSceneColorHalf(builder, topology, features, allocated.targets);
  if (!halfRes.ok) return halfRes;
  const postHalf = halfRes.value;

  const afterMbRes = runFeatureStages(builder, features, allocated.targets, ['after-motion-blur']);
  if (!afterMbRes.ok) return afterMbRes;

  let gradeSource = allocated.targets.currentColor;
  let bloomHalf = postHalf;
  const addLocalExposure = deps?.slots?.get('auto-exposure')?.addLocalExposurePasses;
  if (topology.localExposure && postHalf !== undefined && addLocalExposure !== undefined) {
    const local = addLocalExposure(builder, topology, allocated.targets, postHalf);
    if (!local.ok) return local;
    gradeSource = local.value.scene;
    bloomHalf = local.value.bloom;
  }
  const glareRes = buildPostGlareOrBloomInputs(
    builder,
    topology,
    allocated,
    postHalf,
    bloomHalf,
    deps,
  );
  if (!glareRes.ok) return glareRes;
  const glareOrBloomTex = glareRes.value;

  const preTonemapHdr = allocated.targets.currentColor;
  const snaps = addSnapshotCopyPasses(builder, topology, preTonemapHdr);
  if (!snaps.ok) return snaps;
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: preTonemapHdr,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;

  const tmRes = runTonemapAndPostStages(
    builder,
    topology,
    features,
    allocated,
    gradeSource,
    glareOrBloomTex,
  );
  if (!tmRes.ok) return tmRes;
  const debugLinesHandled = tmRes.value;

  const afterPost = runFeatureStages(builder, features, allocated.targets, ['after-post']);
  if (!afterPost.ok) return afterPost;
  const extraRb = addExtraReadbackPasses(builder, topology);
  if (!extraRb.ok) return extraRb;
  return addStandardPresentFinalizePasses(
    builder,
    topology,
    features,
    allocated,
    debugLinesHandled,
  );
}

export function hasActiveSsgi(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  return features.some((feature) => feature.enabled !== false && feature.name === 'kernel.ssgi');
}

export interface RenderPathMidAndTransparentInput {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly excludedFeatures: readonly (
    | KernelRenderFeature<KernelStandardPipelineFrame>
    | undefined
  )[];
  readonly allocated: StandardGraphTargets;
  readonly isMsaa: boolean;
  readonly compositeOnly: boolean;
  readonly forwardHzb?: KernelGraphTextureHandle | undefined;
  readonly forwardScreenSurface?: KernelGraphTextureHandle | undefined;
  readonly opaqueResolve?: readonly KernelGraphTextureHandle[] | undefined;
  readonly deps?: KernelStandardPipelineRuntimeDeps | undefined;
}

function isPostWaterSkyFogFeature(f: KernelRenderFeature<KernelStandardPipelineFrame>): boolean {
  return (
    f.name === 'kernel.light-shaft-occlusion' ||
    f.name === 'kernel.opaque-fog' ||
    f.name.includes('atmosphere-sky')
  );
}

function splitAfterOpaqueFeatures(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  excludedFeatures: readonly (KernelRenderFeature<KernelStandardPipelineFrame> | undefined)[],
): {
  readonly midFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly cloudAfterOpaque: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly preFogAfterOpaque: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly preWaterAfterOpaque: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly postWaterSkyFogAfterOpaque: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
} {
  const midFeatures = filterExcludedFeatures(features, excludedFeatures);
  const afterWater = (f: KernelRenderFeature<KernelStandardPipelineFrame>) =>
    f.installBeforeWater !== undefined;
  const preFogAfterOpaque = midFeatures.filter(
    (f) => f.enabled !== false && f.stage === 'after-opaque' && !afterWater(f),
  );
  return {
    midFeatures,
    cloudAfterOpaque: midFeatures.filter(
      (f) => f.enabled !== false && f.stage === 'after-opaque' && afterWater(f),
    ),
    preFogAfterOpaque,
    preWaterAfterOpaque: preFogAfterOpaque.filter((f) => !isPostWaterSkyFogFeature(f)),
    postWaterSkyFogAfterOpaque: preFogAfterOpaque.filter((f) => isPostWaterSkyFogFeature(f)),
  };
}

function addClusterLodDebugRasterIfNeeded(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
  slots?: RenderPluginSlotRegistry | undefined,
): Result<void, KernelError> {
  if (isMsaa || topology.clusterLodDebug !== true) return ok(undefined);
  const addDebugRaster = slots?.get('cluster-lod')?.addDebugRasterPass;
  if (addDebugRaster === undefined) return ok(undefined);
  const clDbg = addDebugRaster(
    builder,
    allocated.mainDepth,
    topology.renderScale,
    allocated.targets.extras['visibility-hit'],
  );
  if (!clDbg.ok) return clDbg;
  allocated.targets.setExtra('cluster-lod-vis-id', clDbg.value);
  return ok(undefined);
}

function resolveForwardSlwContactMask(
  topology: KernelStandardGraphTopology,
  forwardScreenSurface: KernelGraphTextureHandle | undefined,
  contactMask: KernelGraphTextureHandle | undefined,
): KernelGraphTextureHandle | undefined {
  return topology.forwardScreenRoute === 'route-b'
    ? contactMask
    : (forwardScreenSurface ?? contactMask);
}

function addMsaaColorResyncPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcColor: KernelGraphTextureHandle,
  dstMsaa: KernelGraphTextureHandle,
  passName: string,
  compositeOnly: boolean,
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass(passName, {
    when: compositeOnly ? () => false : (frame) => !frame.compositeOnly,
    reads: [srcColor],
    colorAttachments: [
      {
        target: dstMsaa,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      b.bindSampler(1, frame.postSampler);
      bg = b.finish();
    },
    encode(pass, frame) {
      const sid = frame.getPresentBlitMsaaShader?.(dstMsaa.format);
      if (sid !== undefined && sid !== 0) {
        pass.drawFullscreen(sid, bg as BindingSetId);
      }
    },
  });
}

function readInitialMsaaHdrRevision(
  builder: RenderPathMidAndTransparentInput['builder'],
  hdrColor: RenderPathMidAndTransparentInput['allocated']['hdrColor'],
  isMsaa: boolean,
): number {
  return isMsaa ? (builder.textureWriteRevision?.(hdrColor) ?? 0) : 0;
}

function publishCloudTargets({ allocated, topology }: RenderPathMidAndTransparentInput): void {
  if (allocated.shadowDepth)
    allocated.targets.setExtra?.('cloud-opaque-shadow', allocated.shadowDepth);
  allocated.targets.setExtraMeta?.('cloudForward', !topology.deferredPath);
  allocated.targets.setExtraMeta?.('cloudDirect', topology.cloudDirect === true);
  allocated.targets.setExtraMeta?.('cloudReflection', topology.cloudReflection === true);
}

export function addRenderPathMidAndTransparentPhase(
  input: RenderPathMidAndTransparentInput,
): Result<void, KernelError> {
  const {
    builder,
    topology,
    features,
    excludedFeatures,
    allocated,
    isMsaa,
    compositeOnly,
    forwardHzb,
    forwardScreenSurface,
    opaqueResolve,
    deps,
  } = input;
  const clDbgRes = addClusterLodDebugRasterIfNeeded(
    builder,
    topology,
    allocated,
    isMsaa,
    deps?.slots,
  );
  if (!clDbgRes.ok) return clDbgRes;
  const {
    midFeatures,
    cloudAfterOpaque,
    preFogAfterOpaque,
    preWaterAfterOpaque,
    postWaterSkyFogAfterOpaque,
  } = splitAfterOpaqueFeatures(features, excludedFeatures);
  if (cloudAfterOpaque.length) publishCloudTargets(input);

  // Track writes to 1x hdrColor / currentColor so subsequent 4x MSAA passes
  // (opaque fog, forward SLW, transparent) never load stale msaaColor and wipe out
  // 1x after-opaque outputs such as volumetric clouds, aerial perspective, or decals.
  let syncedHdrRev = readInitialMsaaHdrRevision(builder, allocated.hdrColor, isMsaa);
  const syncCurrentColorToMsaaIfNeeded = (passName: string): Result<void, KernelError> => {
    if (!isMsaa || allocated.msaaColor === undefined) return ok(undefined);
    const curColor = allocated.targets.currentColor;
    const hdrRev = builder.textureWriteRevision?.(allocated.hdrColor) ?? 0;
    if (curColor.id === allocated.hdrColor.id && hdrRev === syncedHdrRev) {
      return ok(undefined);
    }
    return addMsaaColorResyncPass(builder, curColor, allocated.msaaColor, passName, compositeOnly);
  };
  const markMsaaResolved = (): void => {
    if (!isMsaa) return;
    allocated.targets.setCurrentColor(allocated.hdrColor);
    syncedHdrRev = builder.textureWriteRevision?.(allocated.hdrColor) ?? 0;
  };

  const emitOpaqueFogAndUnfogged = (): Result<void, KernelError> => {
    const willRunOpaqueFog =
      topology.hasOpaqueFog === true &&
      topology.directTargetOutput !== true &&
      !compositeOnly &&
      deps?.opaqueFogShaders !== undefined;
    if (willRunOpaqueFog) {
      const syncRes = syncCurrentColorToMsaaIfNeeded('standard-msaa-color-resync-fog');
      if (!syncRes.ok) return syncRes;
    }
    const res = addStandardOpaqueFogAndUnfoggedPhase(
      builder,
      topology,
      features,
      allocated.targets,
      isMsaa ? (allocated.msaaColor ?? allocated.hdrColor) : allocated.targets.currentColor,
      allocated.mainDepth,
      isMsaa ? 4 : 1,
      deps,
      allocated.deferredGbuffer === undefined
        ? () =>
            addOpaqueScenePass(
              builder,
              allocated.sceneColorTargets,
              opaqueResolve,
              false,
              allocated.mainDepth,
              allocated.shadowDepth,
              true,
              topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
              topology.hasExternalDepthTarget === true,
              isMsaa,
              topology.hasStencil === true,
              forwardScreenSurface ?? allocated.contactMask,
              allocated.targets.extras['light-function-atlas'],
              true,
              forwardHzb,
              allocated.ssrHistoryRead,
              allocated.forwardSsaoMask,
              false,
              false,
              compositeOnly,
              {
                passName: STANDARD_FORWARD_OPAQUE_UNFOGGED_LABEL,
                spotShadowDepth: allocated.spotShadowDepth,
                pointShadowDepth: allocated.pointShadowDepth,
                forceLoadColor: true,
                forceLoadDepth: true,
                fogSplitFilter: 'unfogged-only',
              },
            )
        : undefined,
      isMsaa ? allocated.hdrColor : undefined,
    );
    if (res.ok && willRunOpaqueFog) {
      markMsaaResolved();
    }
    return res;
  };

  let sceneCompositions: (() => Result<void, KernelError>)[] | undefined;
  const emitWaterSlwPhase = (
    pairedMediumBackdrop?: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    if (topology.hasWaterSlw !== true || !topology.supportsScene4Bgl) return ok(undefined);
    const backdropRes = ensureWaterSlwBackdrop(
      builder,
      topology,
      allocated,
      isMsaa,
      pairedMediumBackdrop,
    );
    if (!backdropRes.ok) return backdropRes;
    const waterBackdrop = backdropRes.value;
    const deferredCtx = resolveDeferredWaterSlwContext(allocated, deps);
    let waterOpaqueDepth = allocated.opaqueDepthSnapshot;
    if (
      !waterOpaqueDepth &&
      (deferredCtx || (!topology.waterUnderwater && cloudAfterOpaque.length))
    ) {
      const copied = copyWaterSlwDepth(builder, topology, allocated, isMsaa);
      if (!copied.ok) return copied;
      waterOpaqueDepth = copied.value;
    }
    if (!topology.waterUnderwater && waterOpaqueDepth && cloudAfterOpaque.length) {
      allocated.targets.setExtra('cloud-water-depth', waterOpaqueDepth);
      // prepares VRT before SLW.
      // adds the refraction draw
      // only when the near plane can intersect the water surface.
      const backdrop = topology.waterPossiblyIntersecting ? waterBackdrop : undefined;
      sceneCompositions = [];
      for (const feature of cloudAfterOpaque) {
        if (!feature.installBeforeWater) {
          sceneCompositions.push(() => feature.install(builder, allocated.targets));
          continue;
        }
        const prepared = feature.installBeforeWater(builder, allocated.targets, backdrop);
        if (!prepared.ok) return prepared;
        sceneCompositions.push(prepared.value);
      }
    }
    if (deferredCtx && waterOpaqueDepth) {
      return addDeferredWaterSlwPipelinePasses({
        builder,
        topology,
        allocated,
        waterBackdrop,
        waterOpaqueDepth,
        slwShaders: deferredCtx.slwShaders,
        slwBuffers: deferredCtx.slwBuffers,
        slwQueues: deferredCtx.slwQueues,
        deps: deferredCtx.deps,
        compositeOnly,
      });
    }
    const syncRes = syncCurrentColorToMsaaIfNeeded('standard-msaa-color-resync-water');
    if (!syncRes.ok) return syncRes;
    const slwRes = addForwardWaterSlwPass({
      builder,
      topology,
      allocated,
      isMsaa,
      compositeOnly,
      forwardScreenSurface,
      forwardHzb,
      waterBackdrop,
      deps,
    });
    if (slwRes.ok) markMsaaResolved();
    return slwRes;
  };

  const ensureTransparentSsrBackdrop = (
    existingBackdrop: KernelGraphTextureHandle | undefined,
    dynamicGiHzb: KernelGraphTextureHandle | undefined,
    whenCopy?: (frame: KernelStandardPipelineFrame) => boolean,
  ): Result<KernelGraphTextureHandle | undefined, KernelError> => {
    const base = existingBackdrop ?? allocated.opaqueColorSnapshot;
    if (base !== undefined || dynamicGiHzb === undefined || topology.directTargetOutput === true) {
      return ok(base);
    }
    const texRes = builder.createTexture('dynamic-gi-transparent-ssr-backdrop', {
      format: allocated.hdrColor.format,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      ...resolveInternalSceneSizeDesc(topology),
    });
    if (!texRes.ok) return texRes;
    const copyRes = builder.addCopyTexturePass('dynamic-gi-transparent-ssr-backdrop-copy', {
      ...(whenCopy === undefined ? {} : { when: whenCopy }),
      source: isMsaa ? allocated.hdrColor : allocated.targets.currentColor,
      destination: texRes.value,
    });
    if (!copyRes.ok) return copyRes;
    return ok(texRes.value);
  };

  const resolveDynamicGiTransparentExtras = (
    existingBackdrop: KernelGraphTextureHandle | undefined,
    frontLayerSec?: {
      readonly reflTex: KernelGraphTextureHandle;
      readonly frontDepthTex?: KernelGraphTextureHandle | undefined;
      readonly isActive?: (() => boolean) | undefined;
    },
  ): Result<
    | {
        readonly hzb?: KernelGraphTextureHandle | undefined;
        readonly ssrBackdrop?: KernelGraphTextureHandle | undefined;
        readonly fallbackHzb?: KernelGraphTextureHandle | undefined;
        readonly fallbackSsrBackdrop?: KernelGraphTextureHandle | undefined;
        readonly isFrontLayerActive?: (() => boolean) | undefined;
        readonly useInlineSsrFallback?: (() => boolean) | undefined;
        readonly translucencyGi?: KernelGraphTextureHandle | undefined;
        readonly volumetricFog3d?: KernelGraphTextureHandle | undefined;
      }
    | undefined,
    KernelError
  > => {
    const dynamicGiHzb = allocated.targets.extras.dynamicGiHzbRaw;
    const dynamicGiGi =
      allocated.targets.extras.dynamicGiTranslucencyRcAtlas ??
      allocated.targets.extras.dynamicGiTranslucencyGi;
    const volFog3d = allocated.targets.extras['volumetric-fog-integrated-3d'];
    if (frontLayerSec !== undefined) {
      const isFrontActive = frontLayerSec.isActive;
      const isDynamicGiReflActive = allocated.targets.extraMeta?.dynamicGiReflectionsActive as
        | (() => boolean)
        | undefined;
      const useInlineSsrFallback = () =>
        topology.forwardInlineSsr === true && isDynamicGiReflActive?.() !== true;
      const fallbackRes =
        isFrontActive === undefined
          ? ok(existingBackdrop ?? allocated.opaqueColorSnapshot)
          : ensureTransparentSsrBackdrop(
              existingBackdrop,
              dynamicGiHzb,
              (frame) =>
                !frame.compositeOnly &&
                shouldRenderStandardTransparentPass(frame) &&
                !isFrontActive() &&
                useInlineSsrFallback(),
            );
      if (!fallbackRes.ok) return fallbackRes;
      return ok({
        hzb: frontLayerSec.frontDepthTex,
        ssrBackdrop: frontLayerSec.reflTex,
        fallbackHzb: dynamicGiHzb,
        fallbackSsrBackdrop: fallbackRes.value,
        isFrontLayerActive: isFrontActive,
        useInlineSsrFallback,
        translucencyGi: dynamicGiGi,
        volumetricFog3d: volFog3d,
      });
    }
    if (dynamicGiHzb === undefined && dynamicGiGi === undefined && volFog3d === undefined) {
      return ok(undefined);
    }
    const backdropRes = ensureTransparentSsrBackdrop(
      existingBackdrop,
      dynamicGiHzb,
      (frame) => !frame.compositeOnly && shouldRenderStandardTransparentPass(frame),
    );
    if (!backdropRes.ok) return backdropRes;
    return ok({
      hzb: dynamicGiHzb,
      ssrBackdrop: backdropRes.value,
      translucencyGi: dynamicGiGi,
      volumetricFog3d: volFog3d,
    });
  };

  const resolveOitDynamicGiExtras = () => {
    const oitDynamicGiHzb = allocated.targets.extras.dynamicGiHzbRaw;
    return {
      dynamicGiHzb: oitDynamicGiHzb,
      dynamicGiTranslucencyGi:
        allocated.targets.extras.dynamicGiTranslucencyRcAtlas ??
        allocated.targets.extras.dynamicGiTranslucencyGi,
      dynamicGiSsrBackdrop:
        oitDynamicGiHzb !== undefined
          ? isMsaa
            ? allocated.hdrColor
            : allocated.targets.currentColor
          : undefined,
      volumetricFog3d: allocated.targets.extras['volumetric-fog-integrated-3d'],
    };
  };

  const resolveTransparentQueueRange = (useOit: boolean): readonly [number, number] | undefined => {
    if (useOit) return [4000, 5000];
    if (topology.hasWaterSlw === true && topology.supportsScene4Bgl) return [2551, 5000];
    return undefined;
  };

  const emitTransparentMainPass = (
    transpTargets: readonly KernelGraphTextureHandle[],
    transpResolve: readonly KernelGraphTextureHandle[] | undefined,
    pairedMediumBackdrop: KernelGraphTextureHandle | undefined,
    useOit: boolean,
    transparentQueueRange: readonly [number, number] | undefined,
    frontLayerSec: ReturnType<typeof installOptionalDynamicGiSecondaryRefl> extends Result<
      infer T,
      KernelError
    >
      ? T
      : never,
  ): Result<void, KernelError> => {
    const useTransmission = topology.hasTransmission === true && topology.supportsScene4Bgl;
    if (useTransmission) {
      return addTransmissionScenePasses(
        builder,
        topology,
        allocated,
        transpTargets,
        transpResolve,
        isMsaa,
        pairedMediumBackdrop,
        useOit ? [OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE, 5000] : undefined,
      );
    }
    const transpDynamicGiRes = topology.supportsScene4Bgl
      ? resolveDynamicGiTransparentExtras(pairedMediumBackdrop, frontLayerSec)
      : ok(undefined);
    if (!transpDynamicGiRes.ok) return transpDynamicGiRes;
    return addTransparentScenePass(
      builder,
      transpTargets,
      transpResolve,
      false,
      allocated.mainDepth,
      allocated.shadowDepth,
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
      isMsaa,
      topology.hasStencil === true,
      undefined,
      undefined,
      undefined,
      !isMsaa ? shouldRenderStandardTransparentPass : undefined,
      allocated.contactMask,
      allocated.opaqueDepthSnapshot,
      allocated.opaqueColorSnapshot,
      transparentQueueRange,
      compositeOnly,
      allocated.spotShadowDepth,
      allocated.pointShadowDepth,
      undefined,
      transpDynamicGiRes.value,
    );
  };

  const emitTransparentPhase = (
    pairedMediumBackdrop: KernelGraphTextureHandle | undefined,
  ): Result<void, KernelError> => {
    if (!topology.hasTransparent) return ok(undefined);
    const transpTargets =
      allocated.sceneColorTargets.length > 1 || isMsaa
        ? allocated.sceneColorTargets
        : [allocated.targets.currentColor];
    const transpResolve = isMsaa ? allocated.resolveColorTargets : undefined;
    const addOitPasses = resolveActiveOitPassEmitter(topology, deps);
    const useOit = addOitPasses !== undefined;
    const transparentQueueRange = resolveTransparentQueueRange(useOit);
    const secRange: readonly [number, number] =
      transparentQueueRange ??
      (topology.hasWaterSlw === true && topology.supportsScene4Bgl ? [2551, 5000] : [2501, 5000]);
    const frontLayerSecRes = installOptionalDynamicGiSecondaryRefl(
      builder,
      allocated.targets,
      !isMsaa && topology.supportsScene4Bgl,
      'front-layer',
      allocated.mainDepth,
      secRange,
      topology.renderScale,
    );
    if (!frontLayerSecRes.ok) return frontLayerSecRes;
    const trRcAtlasRes = installOptionalDynamicGiTranslucencyRcRefl(
      builder,
      allocated.targets,
      topology.supportsScene4Bgl,
    );
    if (!trRcAtlasRes.ok) return trRcAtlasRes;
    const syncRes = syncCurrentColorToMsaaIfNeeded('standard-msaa-color-resync-transparent');
    if (!syncRes.ok) return syncRes;
    const transp = emitTransparentMainPass(
      transpTargets,
      transpResolve,
      pairedMediumBackdrop,
      useOit,
      transparentQueueRange,
      frontLayerSecRes.value,
    );
    if (!transp.ok) return transp;
    if (addOitPasses !== undefined) {
      const oitRes = addOitPasses(builder, {
        topology,
        targets: allocated.targets,
        targetColor: transpTargets[0] as KernelGraphTextureHandle,
        resolveColor: transpResolve?.[0],
        depthHandle: allocated.mainDepth,
        depthHasStencil:
          topology.hasStencil === true || depthFormatHasStencil(allocated.mainDepth.format),
        shadowDepth: allocated.shadowDepth,
        spotShadowDepth: allocated.spotShadowDepth,
        pointShadowDepth: allocated.pointShadowDepth,
        contactMask: forwardScreenSurface ?? allocated.contactMask,
        forwardHzb,
        forwardSsaoMask: allocated.forwardSsaoMask,
        ssrHistoryRead: allocated.ssrHistoryRead,
        ...resolveOitDynamicGiExtras(),
        prepareFallbackOit: (frame, res, draws) =>
          prepareFallbackOitDrawList(
            frame,
            res,
            draws,
            allocated.shadowDepth,
            allocated.spotShadowDepth,
            forwardScreenSurface ?? allocated.contactMask,
            forwardHzb,
            allocated.forwardSsaoMask,
            allocated.ssrHistoryRead,
          ),
      });
      if (!oitRes.ok) return oitRes;
    }
    markMsaaResolved();
    return ok(undefined);
  };

  const captureOpaqueSnapshots = (): Result<KernelGraphTextureHandle | undefined, KernelError> => {
    const snapRes = addOptionalOpaqueSnapshots(builder, topology, allocated, isMsaa);
    if (!snapRes.ok) return snapRes;
    if (allocated.opaqueDepthSnapshot !== undefined) {
      allocated.targets.setExtra?.('opaque-depth', allocated.opaqueDepthSnapshot);
    }
    return snapRes;
  };

  const runUnderwaterMidPhase = (): Result<void, KernelError> => {
    //. Normal scene composition is
    // already included in the later refraction copy for submerged cameras.
    const preDepth = runFeatureStages(builder, midFeatures, allocated.targets, ['after-depth']);
    if (!preDepth.ok) return preDepth;
    const preOpaque = runFeatureStages(builder, preFogAfterOpaque, allocated.targets, [
      'after-opaque',
    ]);
    if (!preOpaque.ok) return preOpaque;
    // Let the submerged view's medium settings control fog independently
    // from scene cloud composition.
    const cloudRes = runFeatureStages(builder, cloudAfterOpaque, allocated.targets, [
      'after-opaque',
    ]);
    if (!cloudRes.ok) return cloudRes;
    const preTransp = runFeatureStages(builder, midFeatures, allocated.targets, [
      'before-transparent',
    ]);
    if (!preTransp.ok) return preTransp;
    const transpRes = emitTransparentPhase(undefined);
    if (!transpRes.ok) return transpRes;
    const snapRes = captureOpaqueSnapshots();
    if (!snapRes.ok) return snapRes;
    const waterStage = runFeatureStages(builder, midFeatures, allocated.targets, ['before-medium']);
    if (!waterStage.ok) return waterStage;
    return emitWaterSlwPhase(snapRes.value);
  };

  if (topology.waterUnderwater === true) {
    return runUnderwaterMidPhase();
  }

  function runAboveWaterMidPhase(): Result<void, KernelError> {
    //. Keep the refraction copy pre-fog.
    // The scene sky, fog and cloud draw use main depth after water has written it.
    const preDepth = runFeatureStages(builder, midFeatures, allocated.targets, ['after-depth']);
    if (!preDepth.ok) return preDepth;
    const preOpaque = runFeatureStages(builder, preWaterAfterOpaque, allocated.targets, [
      'after-opaque',
    ]);
    if (!preOpaque.ok) return preOpaque;
    const preMedium = runFeatureStages(builder, midFeatures, allocated.targets, ['before-medium']);
    if (!preMedium.ok) return preMedium;
    const snapRes = captureOpaqueSnapshots();
    if (!snapRes.ok) return snapRes;
    const waterSlwRes = emitWaterSlwPhase(snapRes.value);
    if (!waterSlwRes.ok) return waterSlwRes;
    const postWaterSkyFog = runFeatureStages(
      builder,
      postWaterSkyFogAfterOpaque,
      allocated.targets,
      ['after-opaque'],
    );
    if (!postWaterSkyFog.ok) return postWaterSkyFog;
    const fogRes = emitOpaqueFogAndUnfogged();
    if (!fogRes.ok) return fogRes;
    if (sceneCompositions) {
      for (const compose of sceneCompositions) {
        const result = compose();
        if (!result.ok) return result;
      }
    } else {
      const cloudRes = runFeatureStages(builder, cloudAfterOpaque, allocated.targets, [
        'after-opaque',
      ]);
      if (!cloudRes.ok) return cloudRes;
    }
    const preTransp = runFeatureStages(builder, midFeatures, allocated.targets, [
      'before-transparent',
    ]);
    if (!preTransp.ok) return preTransp;
    return emitTransparentPhase(snapRes.value);
  }

  if (topology.hasWaterSlw === true) return runAboveWaterMidPhase();

  const preDepth = runFeatureStages(builder, midFeatures, allocated.targets, ['after-depth']);
  if (!preDepth.ok) return preDepth;
  const preOpaque = runFeatureStages(builder, preFogAfterOpaque, allocated.targets, [
    'after-opaque',
  ]);
  if (!preOpaque.ok) return preOpaque;
  const fogRes = emitOpaqueFogAndUnfogged();
  if (!fogRes.ok) return fogRes;
  const cloudRes = runFeatureStages(builder, cloudAfterOpaque, allocated.targets, ['after-opaque']);
  if (!cloudRes.ok) return cloudRes;
  const mid = runFeatureStages(builder, midFeatures, allocated.targets, [
    'before-medium',
    'before-transparent',
  ]);
  if (!mid.ok) return mid;
  const snapRes = captureOpaqueSnapshots();
  if (!snapRes.ok) return snapRes;
  return emitTransparentPhase(snapRes.value);
}

export function addRenderPathGeometryFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  isMsaa: boolean,
  deps?: { readonly slots?: RenderPluginSlotRegistry | undefined },
): Result<void, KernelError> {
  if (!isMsaa && topology.geometryRoutingDebug === true) {
    const addRoutingDebug = deps?.slots?.get('cluster-lod')?.addGeometryRoutingDebugPass;
    if (addRoutingDebug !== undefined) {
      const grDbg = addRoutingDebug(builder, allocated.mainDepth, topology.renderScale);
      if (!grDbg.ok) return grDbg;
      allocated.targets.setExtra('geometry-routing-id', grDbg.value);
    }
  }
  const postSub = addGeometryPostSubpasses(builder, topology, allocated, isMsaa);
  if (!postSub.ok) return postSub;
  if (allocated.ssrHistoryWrite !== undefined) {
    const histColorSrc =
      isMsaa && !topology.hasTransparent ? allocated.hdrColor : allocated.targets.currentColor;
    const histRes = addSsrSceneColorHistoryPass(builder, histColorSrc, allocated.ssrHistoryWrite);
    if (!histRes.ok) return histRes;
  }
  return runFeatureStages(builder, features, allocated.targets, ['after-transparent', 'scene']);
}
