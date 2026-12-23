// SI-metric & ForgeaX RH Y-up RenderGraph implementation of WaterInfo rendering:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterInfoRendering.h:22-48
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterInfoRendering.cpp:41-648
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterZoneActor.cpp:830-859

import type * as RK from '@forgeax/engine-render-kernel';
import {
  KERNEL_VERTEX_LAYOUT_STANDARD,
  ok,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
} from '@forgeax/engine-render-kernel';

type BindingSetId = RK.BindingSetId;
type KernelAssetApi = RK.KernelAssetApi;
type KernelError = RK.KernelError;
type KernelGraphFrameResources = RK.KernelGraphFrameResources;
type KernelGraphRasterEncoder = RK.KernelGraphRasterEncoder;
type KernelGraphTextureHandle = RK.KernelGraphTextureHandle;
type KernelRenderFeature<F> = RK.KernelRenderFeature<F>;
type KernelRenderGraphBuilderLike<F> = RK.KernelRenderGraphBuilderLike<F>;
type KernelStandardPipelineFrame = RK.KernelStandardPipelineFrame;
type MeshId = RK.MeshId;
type Result<T, E> = RK.Result<T, E>;
type ShaderProgramId = RK.ShaderProgramId;
type TextureFormatCode = RK.TextureFormatCode;
type TextureId = RK.TextureId;

import {
  expandWaterWgslTemplate,
  preprocessWaterWgslModule,
  WATER_RENDER_WGSL_ASSETS,
} from '../shaders/embedded.js';

export const WATER_INFO_KERNEL_FEATURE = 'kernel.water-info' as const;
export const WATER_INFO_FEATURE_IDENTITY = 'water-info-texture' as const;
export const WATER_INFO_DEPTH_PASS = 'water-info-depth' as const;
export const WATER_INFO_COLOR_PASS = 'water-info-color' as const;
export const WATER_INFO_DILATION_PASS = 'water-info-dilation' as const;
export const WATER_INFO_MERGE_COMPUTE_PASS = 'water-info-merge-compute' as const;
export const WATER_INFO_FINALIZE_COMPUTE_PASS = 'water-info-finalize-compute' as const;
export const WATER_INFO_MERGE_RASTER_PASS = 'water-info-merge-raster' as const;
export const WATER_INFO_FINALIZE_RASTER_PASS = 'water-info-finalize-raster' as const;

/**  WaterZone::CaptureZOffset = 64.0f cm -> 0.64 m (WaterZoneActor.h:186). */
export const DEFAULT_WATER_INFO_CAPTURE_Z_OFFSET_M = 0.64;
/**  r.Water.WaterInfo.UndergroundDilationDepthOffset = 64.0f cm -> 0.64 m (WaterInfoRendering.cpp:137, 153). */
export const DEFAULT_WATER_INFO_UNDERGROUND_DILATION_DEPTH_OFFSET_M = 0.64;
/**  r.Water.WaterInfo.DilationOverwriteMinimumDistance = 128.0f cm -> 1.28 m (WaterInfoRendering.cpp:136, 152). */
export const DEFAULT_WATER_INFO_DILATION_OVERWRITE_MIN_DISTANCE_M = 1.28;
/**  r.Water.FallbackDepth = 3000.0f cm -> 30.0 m (WaterZoneActor.cpp:38-42). */
export const DEFAULT_WATER_INFO_FALLBACK_DEPTH_M = 30.0;
export const MIN_WATER_INFO_RESOLUTION_PX = 1;
export const MAX_WATER_INFO_RESOLUTION_PX = 4096;
export const MAX_WATER_INFO_VELOCITY_BLUR_RADIUS = 16;

const DEFAULT_MAX_CONCURRENT_SLOTS = 8;
const CAPTURE_DEPTH_USAGE = 0x10;
const CAPTURE_COLOR_USAGE = 0x14;
const COMPUTE_OUTPUT_USAGE = 0x0d;
const RASTER_OUTPUT_USAGE = 0x15;
const GPU_TEX_COPY_DST = 0x02;
const F16_NORM_HEIGHT_COMPARE_EPS = 1.0e-3;
const F32_NORM_HEIGHT_COMPARE_EPS = 1.0e-6;
const MIN_CAPTURE_SPAN_M = 1.0e-3;
const MIN_ORTHO_FAR_PLANE_M = 4096.0;
const ORTHO_FAR_MARGIN_M = 1024.0;
const COMPUTE_WORKGROUP_SIZE = 8;

export type WaterInfoFormat = 'rgba16f' | 'rgba32f';
export type WaterInfoGpuFormat = 'rgba16float' | 'rgba32float';
export type WaterInfoExecutionMode = 'compute' | 'raster';

export type WaterInfoContext = Readonly<{
  widthPx: number;
  heightPx: number;
  format: WaterInfoFormat;
  centerXZ: readonly [number, number];
  extentXZ: readonly [number, number];
  waterYMinM: number;
  waterYMaxM: number;
  groundYMinM: number;
  captureYM: number;
  velocityBlurRadius: number;
  undergroundDilationDepthOffsetM: number;
  dilationOverwriteMinimumDistanceM: number;
}>;

export type WaterInfoGpuMeshRef = Readonly<{
  meshId: MeshId;
  indexCount: number;
  isUint32Index: boolean;
}>;
export type WaterInfoPackedMeshPayload = Readonly<{ vertices: Float32Array; indices: Uint32Array }>;

export type WaterInfoMeshDraw = Readonly<{
  meshKey: string;
  worldMatrixM: readonly number[];
  gpuMesh?: WaterInfoGpuMeshRef;
  packMesh?: () => WaterInfoPackedMeshPayload | undefined;
}>;

export type WaterInfoCapture = Readonly<{
  key: string;
  digest: string;
  context: WaterInfoContext;
  groundDraws: readonly WaterInfoMeshDraw[];
  waterDraws: readonly WaterInfoMeshDraw[];
  dilationDraws: readonly WaterInfoMeshDraw[];
}>;

export type WaterInfoPublished = Readonly<{
  texture: TextureId;
  gpuFormat: WaterInfoGpuFormat;
  context: WaterInfoContext;
}>;

export type WaterInfoZoneInspection = Readonly<{
  key: string;
  widthPx: number;
  heightPx: number;
  gpuFormat: WaterInfoGpuFormat;
  scheduled: boolean;
  renderCount: number;
}>;

export type WaterInfoKernelFeatureInspection = Readonly<{
  mode: WaterInfoExecutionMode;
  captureWorkFormat: WaterInfoGpuFormat;
  activeZones: number;
  scheduledZones: number;
  retainedMeshes: number;
  totalRenders: number;
  zones: readonly WaterInfoZoneInspection[];
}>;

export type WaterInfoKernelFeatureOptions = Readonly<{
  name?: string | undefined;
  maxSlots?: number | undefined;
  supportsCompute?: boolean | undefined;
  supportsStorageTexture?: boolean | undefined;
  rgba32floatRenderable?: boolean | undefined;
  rgba16floatRenderable?: boolean | undefined;
}>;

export type WaterInfoKernelFeatureHandle = {
  readonly mode: WaterInfoExecutionMode;
  readonly disposed: boolean;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setCaptures(captures: readonly WaterInfoCapture[]): Result<number, KernelError>;
  hasScheduledCaptures(): boolean;
  published(key: string): WaterInfoPublished | undefined;
  inspect(): WaterInfoKernelFeatureInspection;
  clear(): void;
  dispose(): void;
};

type ZoneTextureState = {
  readonly key: string;
  widthPx: number;
  heightPx: number;
  outputGpuFormat: WaterInfoGpuFormat;
  outputTexture: TextureId;
  activeContext: WaterInfoContext;
  hasValidOutput: boolean;
  committedDigest: string;
  pendingCapture: WaterInfoCapture | undefined;
  needsRender: boolean;
  renderCount: number;
};

type ResolvedPassDraw = Readonly<{ mesh: WaterInfoGpuMeshRef; worldMatrixM: readonly number[] }>;

type GraphExecutionSlot = {
  widthPx: number;
  heightPx: number;
  mergedGpuFormat: WaterInfoGpuFormat | undefined;
  readonly workTextures: (TextureId | undefined)[];
  boundZone: ZoneTextureState | undefined;
  drawsByPass: [ResolvedPassDraw[], ResolvedPassDraw[], ResolvedPassDraw[]];
  readonly orthoViewProj: Float32Array;
  baseYM: number;
  invCaptureSpanPerM: number;
  readonly passUniformF32: Float32Array;
  readonly passUniformBytes: Uint8Array;
};

type MergeInputs = readonly [
  KernelGraphTextureHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureHandle,
];
interface MergeFinalizeInstallConfig {
  readonly isComputeMode: boolean;
  readonly slot: GraphExecutionSlot;
  readonly namePrefix: string;
  readonly inputs: MergeInputs;
  readonly mergedTex: KernelGraphTextureHandle;
  readonly outputTex: KernelGraphTextureHandle;
  readonly shaders: readonly [ShaderProgramId, ShaderProgramId];
  readonly isActive: () => boolean;
  readonly onCompleted: () => void;
}

const toFormatCode = (format: WaterInfoGpuFormat): TextureFormatCode =>
  format === 'rgba32float' ? TEXTURE_FORMAT_RGBA32_FLOAT : TEXTURE_FORMAT_RGBA16_FLOAT;

/**
 *  WaterInfoRendering.cpp:287-304 (BuildOrthoMatrix) & 324-334, 557-574 (FLookAtMatrix):
 * ForgeaX RH Y-up top-down ortho locks Forward=(0,-1,0), Up=(0,0,-1), Right=(1,0,0) so
 * worldZ=minZM -> ndcY=+1 -> texelY=0 -> uv.y=0, matching uv=(worldXZ-centerXZ)/extentXZ+0.5 (V2-02).
 */
export function writeWaterInfoOrthoViewProj(
  out: Float32Array,
  context: WaterInfoContext,
  baseYM: number,
): void {
  const scaleX = 2.0 / Math.max(context.extentXZ[0], MIN_CAPTURE_SPAN_M);
  const scaleZ = -2.0 / Math.max(context.extentXZ[1], MIN_CAPTURE_SPAN_M);
  const verticalSpanM = Math.max(context.captureYM - baseYM, MIN_CAPTURE_SPAN_M);
  const scaleY = 1.0 / Math.max(verticalSpanM * 2.0 + ORTHO_FAR_MARGIN_M, MIN_ORTHO_FAR_PLANE_M);
  out.fill(0.0);
  out[0] = scaleX;
  out[6] = scaleY;
  out[9] = scaleZ;
  out[12] = -context.centerXZ[0] * scaleX;
  out[13] = -context.centerXZ[1] * scaleZ;
  out[14] = 1.0 - context.captureYM * scaleY;
  out[15] = 1.0;
}

function createGraphSlot(): GraphExecutionSlot {
  const passUniformF32 = new Float32Array(12);
  return {
    widthPx: 0,
    heightPx: 0,
    mergedGpuFormat: undefined,
    workTextures: [undefined, undefined, undefined, undefined, undefined],
    boundZone: undefined,
    drawsByPass: [[], [], []],
    orthoViewProj: new Float32Array(16),
    baseYM: 0,
    invCaptureSpanPerM: 1,
    passUniformF32,
    passUniformBytes: new Uint8Array(passUniformF32.buffer, 0, passUniformF32.byteLength),
  };
}

export const resolveWaterInfoExecutionMode = (
  options: Pick<WaterInfoKernelFeatureOptions, 'supportsCompute' | 'supportsStorageTexture'>,
): WaterInfoExecutionMode =>
  options.supportsCompute === true && options.supportsStorageTexture !== false
    ? 'compute'
    : 'raster';

export const resolveWaterInfoOutputGpuFormat = (
  requestedFormat: WaterInfoFormat,
  mode: WaterInfoExecutionMode,
  rgba32floatRenderable: boolean,
): WaterInfoGpuFormat =>
  //  WaterZoneActor.cpp:830 & V8-401: raster color output requires float32-renderable.
  requestedFormat === 'rgba32f' && (mode === 'compute' || rgba32floatRenderable)
    ? 'rgba32float'
    : 'rgba16float';

function registerMergeFinalizeShaderPair(
  assets: KernelAssetApi,
  featureName: string,
  isComputeMode: boolean,
  commonPair: readonly [string, string],
  targetFormat: WaterInfoGpuFormat,
  ownedShaders: ShaderProgramId[],
): Result<readonly [ShaderProgramId, ShaderProgramId], KernelError> {
  const registerStage = (isFinalize: boolean): Result<ShaderProgramId, KernelError> => {
    const common = isFinalize ? commonPair[1] : commonPair[0];
    const defines = isFinalize ? new Set(['WATER_INFO_FINALIZE']) : new Set<string>();
    const tag = isFinalize ? 'finalize' : 'merge';
    if (isComputeMode) {
      const tpl = WATER_RENDER_WGSL_ASSETS['water-info/compute'];
      const code = preprocessWaterWgslModule(
        expandWaterWgslTemplate(tpl, [common, targetFormat]),
        defines,
      );
      return assets.registerShaderProgram({
        code,
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
        label: `${featureName}.${tag}.compute.${targetFormat}`,
      });
    }
    const tpl = WATER_RENDER_WGSL_ASSETS['water-info/merge-raster'];
    return assets.registerShaderProgram({
      code: preprocessWaterWgslModule(expandWaterWgslTemplate(tpl, [common]), defines),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [targetFormat],
      sampleCount: 1,
      cullMode: 'none',
      primitiveTopology: 'triangle-list',
      label: `${featureName}.${tag}.raster.${targetFormat}`,
    });
  };
  const mergeRes = registerStage(false);
  if (!mergeRes.ok) return mergeRes;
  ownedShaders.push(mergeRes.value);
  const finalizeRes = registerStage(true);
  if (!finalizeRes.ok) return finalizeRes;
  ownedShaders.push(finalizeRes.value);
  return ok([mergeRes.value, finalizeRes.value] as const);
}

function addSlotCaptureRasterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  slot: GraphExecutionSlot,
  passIndex: 0 | 1 | 2,
  captureShader: ShaderProgramId,
  drawUniformF32: Float32Array,
  drawUniformBytes: Uint8Array,
  colorTarget: KernelGraphTextureHandle,
  depthTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const preparedBindings: BindingSetId[] = [];
  const preparedMeshes: WaterInfoGpuMeshRef[] = [];
  const clearColor: readonly [number, number, number, number] = [0, 0, 0, 0];
  return builder.addRasterPass(passName, {
    colorAttachments: [{ target: colorTarget, loadOp: 'clear', storeOp: 'store', clearColor }],
    depthAttachment: { target: depthTarget, loadOp: 'clear', storeOp: 'discard', clearDepth: 0.0 },
    when: () => slot.boundZone?.needsRender === true,
    prepare: (_frame, res: KernelGraphFrameResources) => {
      preparedBindings.length = 0;
      preparedMeshes.length = 0;
      const draws = slot.boundZone?.needsRender === true ? slot.drawsByPass[passIndex] : [];
      if (draws.length === 0) return;
      drawUniformF32.set(slot.orthoViewProj, 0);
      drawUniformF32[32] = slot.baseYM;
      drawUniformF32[33] = slot.invCaptureSpanPerM;
      drawUniformF32[34] = passIndex === 1 ? 1.0 : 0.0;
      drawUniformF32[35] = 0.0;
      for (const item of draws) {
        for (let idx = 0; idx < 16; idx++) {
          drawUniformF32[16 + idx] = Number(item.worldMatrixM[idx] ?? (idx % 5 === 0 ? 1 : 0));
        }
        const slice = res.writeUniform(drawUniformBytes);
        const setBuilder = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
        preparedBindings.push(setBuilder.finish());
        preparedMeshes.push(item.mesh);
      }
    },
    encode: (pass: KernelGraphRasterEncoder) => {
      if (slot.boundZone?.needsRender !== true || preparedMeshes.length === 0) return;
      pass.setViewport(0, 0, slot.widthPx, slot.heightPx, 0, 1);
      pass.setScissor(0, 0, slot.widthPx, slot.heightPx);
      pass.setShaderPipeline(captureShader, 0, 0, 0);
      for (let idx = 0; idx < preparedMeshes.length; idx++) {
        const mesh = preparedMeshes[idx];
        const bindingSet = preparedBindings[idx];
        if (!mesh || bindingSet === undefined) continue;
        pass.setBindGroup(0, bindingSet);
        pass.setVertexBuffer(0, mesh.meshId);
        pass.setIndexBuffer(mesh.meshId, mesh.isUint32Index);
        pass.drawIndexed(mesh.indexCount, 1, 0, 0, 0);
      }
    },
  });
}

function addSlotMergeFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  cfg: MergeFinalizeInstallConfig,
): Result<void, KernelError> {
  const clearColor: readonly [number, number, number, number] = [0, 0, 0, 0];
  const addStage = (
    baseName: string,
    reads: readonly KernelGraphTextureHandle[],
    target: KernelGraphTextureHandle,
    shader: ShaderProgramId,
    complete: boolean,
  ): Result<void, KernelError> => {
    let bindingSet: BindingSetId = 0 as BindingSetId;
    let slice = { offset: 0, length: 0 };
    const passName = cfg.namePrefix.replace('__PASS__', baseName);
    const bindAll = (res: KernelGraphFrameResources, withTarget: boolean): void => {
      slice = res.writeUniform(cfg.slot.passUniformBytes);
      const setBuilder = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
      for (let idx = 0; idx < reads.length; idx++) {
        const handle = reads[idx];
        if (handle) res.bindTexture(setBuilder, idx + 1, handle);
      }
      if (withTarget) res.bindTexture(setBuilder, reads.length + 1, target);
      bindingSet = setBuilder.finish();
    };
    if (cfg.isComputeMode) {
      return builder.addComputePass(passName, {
        textureReads: reads,
        textureWrites: [target],
        when: cfg.isActive,
        prepare: (_frame, res) => bindAll(res, true),
        encode: (pass) => {
          if (!cfg.isActive() || !bindingSet) return;
          const gx = Math.ceil(cfg.slot.widthPx / COMPUTE_WORKGROUP_SIZE);
          const gy = Math.ceil(cfg.slot.heightPx / COMPUTE_WORKGROUP_SIZE);
          pass.dispatch(shader, bindingSet, slice.offset, slice.length, gx, gy, 1);
          if (complete) cfg.onCompleted();
        },
      });
    }
    return builder.addRasterPass(passName, {
      reads,
      colorAttachments: [{ target, loadOp: 'clear', storeOp: 'store', clearColor }],
      when: cfg.isActive,
      prepare: (_frame, res) => bindAll(res, false),
      encode: (pass) => {
        if (!cfg.isActive() || !bindingSet) return;
        pass.setViewport(0, 0, cfg.slot.widthPx, cfg.slot.heightPx, 0, 1);
        pass.setScissor(0, 0, cfg.slot.widthPx, cfg.slot.heightPx);
        pass.drawFullscreen(shader, bindingSet);
        if (complete) cfg.onCompleted();
      },
    });
  };
  const mergeBase = cfg.isComputeMode
    ? WATER_INFO_MERGE_COMPUTE_PASS
    : WATER_INFO_MERGE_RASTER_PASS;
  const finalBase = cfg.isComputeMode
    ? WATER_INFO_FINALIZE_COMPUTE_PASS
    : WATER_INFO_FINALIZE_RASTER_PASS;
  const mergeRes = addStage(mergeBase, cfg.inputs, cfg.mergedTex, cfg.shaders[0], false);
  return !mergeRes.ok
    ? mergeRes
    : addStage(finalBase, [cfg.mergedTex], cfg.outputTex, cfg.shaders[1], true);
}

export function createWaterInfoKernelFeature(
  assets: KernelAssetApi,
  options: WaterInfoKernelFeatureOptions = {},
): Result<WaterInfoKernelFeatureHandle, KernelError> {
  const featureName = options.name ?? WATER_INFO_KERNEL_FEATURE;
  const maxSlots = Math.max(
    1,
    Math.min(16, Math.floor(options.maxSlots ?? DEFAULT_MAX_CONCURRENT_SLOTS)),
  );
  const mode = resolveWaterInfoExecutionMode(options);
  const isComputeMode = mode === 'compute';
  const rgba32Renderable = options.rgba32floatRenderable === true;
  const captureWorkFormat: WaterInfoGpuFormat = rgba32Renderable ? 'rgba32float' : 'rgba16float';
  const captureWorkFormatCode = toFormatCode(captureWorkFormat);
  const normHeightCompareEps =
    captureWorkFormat === 'rgba16float' ? F16_NORM_HEIGHT_COMPARE_EPS : F32_NORM_HEIGHT_COMPARE_EPS;
  const supportsFloat32Output = isComputeMode || rgba32Renderable;
  const outputUsage = isComputeMode ? COMPUTE_OUTPUT_USAGE : RASTER_OUTPUT_USAGE;

  const ownedShaders: ShaderProgramId[] = [];
  const ownedFallbackTextures: TextureId[] = [];
  const cleanupInit = (): void => {
    for (const texId of ownedFallbackTextures) assets.destroyTexture(texId);
    for (const progId of ownedShaders) assets.destroyShaderProgram(progId);
  };

  const mergeCommonRaw = WATER_RENDER_WGSL_ASSETS['water-info/merge-common'];
  const commonPair = [
    preprocessWaterWgslModule(mergeCommonRaw, new Set()),
    preprocessWaterWgslModule(mergeCommonRaw, new Set(['WATER_INFO_FINALIZE'])),
  ] as const;

  const captureShaderRes = assets.registerShaderProgram({
    code: preprocessWaterWgslModule(mergeCommonRaw, new Set(['WATER_INFO_CAPTURE'])),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
    colorFormats: [captureWorkFormat],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.capture.${captureWorkFormat}`,
  });
  if (!captureShaderRes.ok) return captureShaderRes;
  ownedShaders.push(captureShaderRes.value);

  const regPair = (fmt: WaterInfoGpuFormat) =>
    registerMergeFinalizeShaderPair(
      assets,
      featureName,
      isComputeMode,
      commonPair,
      fmt,
      ownedShaders,
    );
  const pair16Res = regPair('rgba16float');
  if (!pair16Res.ok) {
    cleanupInit();
    return pair16Res;
  }
  const pair32Res = supportsFloat32Output ? regPair('rgba32float') : pair16Res;
  if (!pair32Res.ok) {
    cleanupInit();
    return pair32Res;
  }
  const pair32Shaders = pair32Res.value;

  const createTex = (
    width: number,
    height: number,
    format: TextureFormatCode,
    usage: number,
    tag: string,
  ) => assets.createTexture({ width, height, format, usage, label: `${featureName}.${tag}` });

  const idleSpecs: readonly [TextureFormatCode, number, string][] = [
    [TEXTURE_FORMAT_DEPTH32_FLOAT, CAPTURE_DEPTH_USAGE, 'idle-d'],
    [captureWorkFormatCode, CAPTURE_COLOR_USAGE | GPU_TEX_COPY_DST, 'idle-cap'],
    [TEXTURE_FORMAT_RGBA16_FLOAT, outputUsage | GPU_TEX_COPY_DST, 'idle-out16'],
    ...(supportsFloat32Output
      ? ([[TEXTURE_FORMAT_RGBA32_FLOAT, outputUsage | GPU_TEX_COPY_DST, 'idle-out32']] as [
          TextureFormatCode,
          number,
          string,
        ][])
      : []),
  ];
  for (const [format, usage, tag] of idleSpecs) {
    const created = createTex(1, 1, format, usage, tag);
    if (!created.ok) {
      cleanupInit();
      return created;
    }
    ownedFallbackTextures.push(created.value);
  }
  const idleDepthTex = ownedFallbackTextures[0] as TextureId;
  const idleCapTex = ownedFallbackTextures[1] as TextureId;
  const idleOut16Tex = ownedFallbackTextures[2] as TextureId;
  const idleOut32Tex = (ownedFallbackTextures[3] ?? idleOut16Tex) as TextureId;

  let disposed = false;
  let totalRenders = 0;
  let scheduledSlotCount = 0;
  const zoneStates = new Map<string, ZoneTextureState>();
  const retainedMeshes = new Map<string, WaterInfoGpuMeshRef>();
  const graphSlots = Array.from({ length: maxSlots }, () => createGraphSlot());
  const drawUniformF32 = new Float32Array(36);
  const drawUniformBytes = new Uint8Array(drawUniformF32.buffer, 0, drawUniformF32.byteLength);

  const destroySlotWorkTextures = (slot: GraphExecutionSlot): void => {
    for (const tex of slot.workTextures) if (tex !== undefined) assets.destroyTexture(tex);
    slot.workTextures.fill(undefined);
    slot.widthPx = 0;
    slot.heightPx = 0;
    slot.mergedGpuFormat = undefined;
    slot.boundZone = undefined;
    slot.drawsByPass = [[], [], []];
  };

  const ensureSlotWorkTextures = (
    slot: GraphExecutionSlot,
    widthPx: number,
    heightPx: number,
    mergedFormat: WaterInfoGpuFormat,
    slotIndex: number,
  ): Result<void, KernelError> => {
    if (
      slot.workTextures[0] !== undefined &&
      slot.workTextures[4] !== undefined &&
      slot.widthPx === widthPx &&
      slot.heightPx === heightPx &&
      slot.mergedGpuFormat === mergedFormat
    ) {
      return ok(undefined);
    }
    destroySlotWorkTextures(slot);
    const specs: readonly [TextureFormatCode, number, string][] = [
      [TEXTURE_FORMAT_DEPTH32_FLOAT, CAPTURE_DEPTH_USAGE, 'depth'],
      [captureWorkFormatCode, CAPTURE_COLOR_USAGE, 'ground'],
      [captureWorkFormatCode, CAPTURE_COLOR_USAGE, 'water'],
      [captureWorkFormatCode, CAPTURE_COLOR_USAGE, 'dilation'],
      [toFormatCode(mergedFormat), outputUsage, 'merged'],
    ];
    for (let idx = 0; idx < specs.length; idx++) {
      const spec = specs[idx];
      if (!spec) continue;
      const created = createTex(widthPx, heightPx, spec[0], spec[1], `slot${slotIndex}.${spec[2]}`);
      if (!created.ok) {
        destroySlotWorkTextures(slot);
        return created;
      }
      slot.workTextures[idx] = created.value;
    }
    slot.widthPx = widthPx;
    slot.heightPx = heightPx;
    slot.mergedGpuFormat = mergedFormat;
    return ok(undefined);
  };

  const resolveDrawList = (
    draws: readonly WaterInfoMeshDraw[],
    usedMeshKeys: Set<string>,
  ): Result<ResolvedPassDraw[], KernelError> => {
    const resolved: ResolvedPassDraw[] = [];
    for (const draw of draws) {
      if (draw.gpuMesh !== undefined) {
        if (draw.gpuMesh.indexCount >= 3)
          resolved.push({ mesh: draw.gpuMesh, worldMatrixM: draw.worldMatrixM });
        continue;
      }
      usedMeshKeys.add(draw.meshKey);
      const cached = retainedMeshes.get(draw.meshKey);
      if (cached !== undefined) {
        resolved.push({ mesh: cached, worldMatrixM: draw.worldMatrixM });
        continue;
      }
      const packed = draw.packMesh?.();
      if (packed === undefined || packed.indices.length < 3 || packed.vertices.length < 36)
        continue;
      const vBytes = new Uint8Array(
        packed.vertices.buffer,
        packed.vertices.byteOffset,
        packed.vertices.byteLength,
      );
      const iBytes = new Uint8Array(
        packed.indices.buffer,
        packed.indices.byteOffset,
        packed.indices.byteLength,
      );
      const desc = {
        vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
        vertexCount: packed.vertices.length / 12,
        indexCount: packed.indices.length,
        isUint32Index: true,
        label: `${featureName}.mesh.${draw.meshKey}`,
      };
      const created = assets.createMesh(desc, vBytes, iBytes);
      if (!created.ok) return created;
      const record: WaterInfoGpuMeshRef = {
        meshId: created.value,
        indexCount: packed.indices.length,
        isUint32Index: true,
      };
      retainedMeshes.set(draw.meshKey, record);
      resolved.push({ mesh: record, worldMatrixM: draw.worldMatrixM });
    }
    return ok(resolved);
  };

  const clearDynamicResources = (): void => {
    scheduledSlotCount = 0;
    for (const slot of graphSlots) destroySlotWorkTextures(slot);
    for (const zone of zoneStates.values()) assets.destroyTexture(zone.outputTexture);
    zoneStates.clear();
    for (const record of retainedMeshes.values()) assets.destroyMesh(record.meshId);
    retainedMeshes.clear();
  };

  const packSlotPassUniforms = (slot: GraphExecutionSlot, ctx: WaterInfoContext): void => {
    const baseYM = Math.min(ctx.groundYMinM, ctx.waterYMinM);
    const spanM = Math.max(ctx.captureYM - baseYM, MIN_CAPTURE_SPAN_M);
    slot.baseYM = baseYM;
    slot.invCaptureSpanPerM = 1.0 / spanM;
    writeWaterInfoOrthoViewProj(slot.orthoViewProj, ctx, baseYM);
    const blur = Math.max(
      0,
      Math.min(MAX_WATER_INFO_VELOCITY_BLUR_RADIUS, Math.round(ctx.velocityBlurRadius)),
    );
    slot.passUniformF32.set([
      ctx.widthPx,
      ctx.heightPx,
      ctx.captureYM,
      normHeightCompareEps,
      ctx.waterYMinM,
      ctx.waterYMaxM,
      ctx.groundYMinM,
      ctx.undergroundDilationDepthOffsetM,
      blur,
      ctx.dilationOverwriteMinimumDistanceM,
      baseYM,
      spanM,
    ]);
  };

  const ensureZoneState = (
    capture: WaterInfoCapture,
    widthPx: number,
    heightPx: number,
    desiredFormat: WaterInfoGpuFormat,
  ): Result<ZoneTextureState, KernelError> => {
    const cur = zoneStates.get(capture.key);
    if (
      cur &&
      cur.widthPx === widthPx &&
      cur.heightPx === heightPx &&
      cur.outputGpuFormat === desiredFormat
    ) {
      return ok(cur);
    }
    // ABI-2: Independent 2D TextureId per WaterZone (viewDimension: '2d').
    const createdOut = createTex(
      widthPx,
      heightPx,
      toFormatCode(desiredFormat),
      outputUsage,
      `zone.${capture.key}`,
    );
    if (!createdOut.ok) return createdOut;
    if (cur !== undefined) {
      assets.destroyTexture(cur.outputTexture);
      Object.assign(cur, {
        widthPx,
        heightPx,
        outputGpuFormat: desiredFormat,
        outputTexture: createdOut.value,
        hasValidOutput: false,
        committedDigest: '',
        renderCount: 0,
      });
      return ok(cur);
    }
    const nextState: ZoneTextureState = {
      key: capture.key,
      widthPx,
      heightPx,
      outputGpuFormat: desiredFormat,
      outputTexture: createdOut.value,
      activeContext: capture.context,
      hasValidOutput: false,
      committedDigest: '',
      pendingCapture: undefined,
      needsRender: false,
      renderCount: 0,
    };
    zoneStates.set(capture.key, nextState);
    return ok(nextState);
  };

  const installSlotPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    slotIndex: number,
  ): Result<void, KernelError> => {
    const slot = graphSlots[slotIndex];
    if (!slot) return ok(undefined);
    const prefix = `${featureName}.slot${slotIndex}`;
    const imp = (tag: string, format: 'depth32float' | WaterInfoGpuFormat, pick: () => TextureId) =>
      builder.importTexture(`${prefix}.${tag}`, { format }, pick);

    const depthRes = imp('depth', 'depth32float', () => slot.workTextures[0] ?? idleDepthTex);
    const groundRes = imp('ground', captureWorkFormat, () => slot.workTextures[1] ?? idleCapTex);
    const waterRes = imp('water', captureWorkFormat, () => slot.workTextures[2] ?? idleCapTex);
    const dilationRes = imp(
      'dilation',
      captureWorkFormat,
      () => slot.workTextures[3] ?? idleCapTex,
    );
    if (!depthRes.ok) return depthRes;
    if (!groundRes.ok) return groundRes;
    if (!waterRes.ok) return waterRes;
    if (!dilationRes.ok) return dilationRes;

    const passSpecs = [
      [WATER_INFO_DEPTH_PASS, 0, groundRes.value],
      [WATER_INFO_COLOR_PASS, 1, waterRes.value],
      [WATER_INFO_DILATION_PASS, 2, dilationRes.value],
    ] as const;
    for (const [tag, passIdx, target] of passSpecs) {
      const passRes = addSlotCaptureRasterPass(
        builder,
        `${prefix}.${tag}`,
        slot,
        passIdx,
        captureShaderRes.value,
        drawUniformF32,
        drawUniformBytes,
        target,
        depthRes.value,
      );
      if (!passRes.ok) return passRes;
    }

    const inputs = [groundRes.value, waterRes.value, dilationRes.value] as const;
    const installFormat = (
      targetFormat: WaterInfoGpuFormat,
      suffix: string,
      idleOut: TextureId,
      shaders: readonly [ShaderProgramId, ShaderProgramId],
    ): Result<void, KernelError> => {
      const mergedRes = imp(`merged${suffix}`, targetFormat, () =>
        slot.mergedGpuFormat === targetFormat && slot.workTextures[4] !== undefined
          ? slot.workTextures[4]
          : idleOut,
      );
      const outRes = imp(`output${suffix}`, targetFormat, () =>
        slot.boundZone?.outputGpuFormat === targetFormat ? slot.boundZone.outputTexture : idleOut,
      );
      if (!mergedRes.ok) return mergedRes;
      if (!outRes.ok) return outRes;
      const onCompleted = () => {
        const zone = slot.boundZone;
        if (!zone) return;
        if (zone.pendingCapture !== undefined) {
          zone.committedDigest = zone.pendingCapture.digest;
          zone.pendingCapture = undefined;
        }
        zone.needsRender = false;
        zone.renderCount += 1;
        zone.hasValidOutput = true;
        totalRenders += 1;
        scheduledSlotCount = Math.max(0, scheduledSlotCount - 1);
      };
      const isActive = () =>
        slot.boundZone?.needsRender === true && slot.boundZone.outputGpuFormat === targetFormat;
      const namePrefix = `${prefix}.__PASS__${suffix}`;
      return addSlotMergeFinalizePasses(builder, {
        isComputeMode,
        slot,
        namePrefix,
        inputs,
        mergedTex: mergedRes.value,
        outputTex: outRes.value,
        shaders,
        isActive,
        onCompleted,
      });
    };

    const f16Res = installFormat(
      'rgba16float',
      supportsFloat32Output ? '.f16' : '',
      idleOut16Tex,
      pair16Res.value,
    );
    if (!f16Res.ok) return f16Res;
    return supportsFloat32Output
      ? installFormat('rgba32float', '.f32', idleOut32Tex, pair32Shaders)
      : ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: 'before-shadow',
    enabled: false,
    install(builder) {
      for (let slotIndex = 0; slotIndex < maxSlots; slotIndex++) {
        const res = installSlotPasses(builder, slotIndex);
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  };

  const clampRes = (px: number) =>
    Math.max(MIN_WATER_INFO_RESOLUTION_PX, Math.min(MAX_WATER_INFO_RESOLUTION_PX, Math.floor(px)));

  const collectCaptureActiveMeshKeys = (
    capture: WaterInfoCapture,
    activeMeshKeys: Set<string>,
  ): void => {
    for (const list of [capture.groundDraws, capture.waterDraws, capture.dilationDraws]) {
      for (const draw of list) {
        if (draw.gpuMesh === undefined) activeMeshKeys.add(draw.meshKey);
      }
    }
  };

  const scheduleDirtyZoneIntoSlot = (
    slot: GraphExecutionSlot,
    slotIndex: number,
    entry: { readonly zone: ZoneTextureState; readonly capture: WaterInfoCapture },
    activeMeshKeys: Set<string>,
  ): Result<void, KernelError> => {
    const { widthPx: zW, heightPx: zH, outputGpuFormat: zFmt } = entry.zone;
    const workRes = ensureSlotWorkTextures(slot, zW, zH, zFmt, slotIndex);
    if (!workRes.ok) return workRes;
    const groundRes = resolveDrawList(entry.capture.groundDraws, activeMeshKeys);
    if (!groundRes.ok) return groundRes;
    const waterRes = resolveDrawList(entry.capture.waterDraws, activeMeshKeys);
    if (!waterRes.ok) return waterRes;
    const dilationRes = resolveDrawList(entry.capture.dilationDraws, activeMeshKeys);
    if (!dilationRes.ok) return dilationRes;
    slot.drawsByPass = [groundRes.value, waterRes.value, dilationRes.value];
    packSlotPassUniforms(slot, entry.capture.context);
    // V2-04 & V6-NEW-01: Expose same-frame texture & latest context immediately.
    entry.zone.activeContext = entry.capture.context;
    entry.zone.hasValidOutput = entry.zone.renderCount > 0;
    entry.zone.pendingCapture = entry.capture;
    entry.zone.needsRender = true;
    slot.boundZone = entry.zone;
    return ok(undefined);
  };

  const pruneIdleSlotsAndRetainedMeshes = (
    scheduled: number,
    activeMeshKeys: ReadonlySet<string>,
  ): void => {
    const retainSlotCount = Math.min(maxSlots, Math.max(scheduled, zoneStates.size));
    for (let slotIndex = retainSlotCount; slotIndex < maxSlots; slotIndex++) {
      const idleSlot = graphSlots[slotIndex];
      if (idleSlot) destroySlotWorkTextures(idleSlot);
    }
    for (const [key, rec] of retainedMeshes) {
      if (!activeMeshKeys.has(key)) {
        assets.destroyMesh(rec.meshId);
        retainedMeshes.delete(key);
      }
    }
  };

  const setCaptures = (captures: readonly WaterInfoCapture[]): Result<number, KernelError> => {
    if (disposed) return ok(0);
    for (const slot of graphSlots) {
      slot.boundZone = undefined;
      slot.drawsByPass = [[], [], []];
    }
    const liveZoneKeys = new Set<string>();
    const activeMeshKeys = new Set<string>();
    const dirtyZones: { readonly zone: ZoneTextureState; readonly capture: WaterInfoCapture }[] =
      [];

    for (const capture of captures) {
      const desiredFormat = resolveWaterInfoOutputGpuFormat(
        capture.context.format,
        mode,
        rgba32Renderable,
      );
      liveZoneKeys.add(capture.key);
      collectCaptureActiveMeshKeys(capture, activeMeshKeys);
      const [wPx, hPx] = [clampRes(capture.context.widthPx), clampRes(capture.context.heightPx)];
      const zoneRes = ensureZoneState(capture, wPx, hPx, desiredFormat);
      if (!zoneRes.ok) return zoneRes;
      const zoneState = zoneRes.value;
      if (zoneState.committedDigest !== capture.digest) {
        dirtyZones.push({ zone: zoneState, capture });
      } else {
        zoneState.activeContext = capture.context;
        zoneState.hasValidOutput = zoneState.renderCount > 0;
        zoneState.pendingCapture = undefined;
        zoneState.needsRender = false;
      }
    }

    for (const [key, stale] of zoneStates) {
      if (!liveZoneKeys.has(key)) {
        assets.destroyTexture(stale.outputTexture);
        zoneStates.delete(key);
      }
    }

    let scheduled = 0;
    for (const entry of dirtyZones) {
      if (scheduled >= maxSlots) {
        entry.zone.pendingCapture = undefined;
        entry.zone.needsRender = false;
        continue;
      }
      const slot = graphSlots[scheduled];
      if (!slot) break;
      const scheduleRes = scheduleDirtyZoneIntoSlot(slot, scheduled, entry, activeMeshKeys);
      if (!scheduleRes.ok) return scheduleRes;
      scheduled += 1;
    }

    pruneIdleSlotsAndRetainedMeshes(scheduled, activeMeshKeys);
    scheduledSlotCount = scheduled;
    return ok(scheduled);
  };

  return ok({
    mode,
    get disposed(): boolean {
      return disposed;
    },
    feature,
    setCaptures,
    hasScheduledCaptures: (): boolean => !disposed && scheduledSlotCount > 0,
    published(key: string): WaterInfoPublished | undefined {
      if (disposed) return undefined;
      const zone = zoneStates.get(key);
      return zone?.hasValidOutput
        ? {
            texture: zone.outputTexture,
            gpuFormat: zone.outputGpuFormat,
            context: zone.activeContext,
          }
        : undefined;
    },
    inspect: (): WaterInfoKernelFeatureInspection => ({
      mode,
      captureWorkFormat,
      activeZones: zoneStates.size,
      scheduledZones: scheduledSlotCount,
      retainedMeshes: retainedMeshes.size,
      totalRenders,
      zones: Array.from(zoneStates.values(), (zone) => ({
        key: zone.key,
        widthPx: zone.widthPx,
        heightPx: zone.heightPx,
        gpuFormat: zone.outputGpuFormat,
        scheduled: zone.needsRender,
        renderCount: zone.renderCount,
      })),
    }),
    clear(): void {
      if (!disposed) clearDynamicResources();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearDynamicResources();
      cleanupInit();
    },
  });
}
