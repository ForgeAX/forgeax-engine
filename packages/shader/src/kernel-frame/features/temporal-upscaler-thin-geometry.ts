import {
  TEMPORAL_UPSCALER_DETECT_THIN_GEOMETRY_WGSL,
  TEMPORAL_UPSCALER_MEASURE_COVERAGE_WGSL,
  TEMPORAL_UPSCALER_MOIRE_MEASURE_THIN_WGSL,
  TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL,
} from '../../temporal-upscaler-source.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../pipeline-types.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../temporal-history.js';
import { TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY } from './scene-velocity-feature.js';
import { temporalUpscalerInputSize } from './temporal-upscaler-graph-targets.js';

const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_UNIFORM = 0x0040;

export const TEMPORAL_UPSCALER_THIN_PARAMS_BYTES = 96;

export type TemporalUpscalerThinGeometryShadingRange =
  | 'foliage'
  | 'foliage-and-hair'
  | 'all'
  | 'varying';
export type TemporalUpscalerThinGeometryDisableReason =
  | 'none'
  | 'disabled-by-config'
  | 'disabled-raster-fallback';
export type TemporalUpscalerThinGeometryCoverageInputStatus =
  | 'inactive'
  | 'deferred-gbuffer'
  | 'forward-material-class'
  | 'deferred-gbuffer-with-forward-override'
  | 'unclassified-material'
  | 'missing-material-input';
export interface TemporalUpscalerThinGeometryConfigOptions {
  readonly thinGeometryShadingRange?: TemporalUpscalerThinGeometryShadingRange | undefined;
  readonly thinGeometryMaxRelaxationWeight?: number | undefined;
  readonly thinGeometryMinKeepLineContrast?: number | undefined;
  readonly thinGeometryHighContrastLineWeight?: number | undefined;
  readonly thinGeometryErrorMultiplier?: number | undefined;
  readonly thinGeometryLineFadeRate?: number | undefined;
  readonly thinGeometryLineFadeRateInsideRegion?: number | undefined;
  readonly thinGeometryTranslucencyRejectionThreshold?: number | undefined;
}

export interface TemporalUpscalerThinGeometryInspection {
  readonly requested: boolean;
  readonly active: boolean;
  readonly disableReason: TemporalUpscalerThinGeometryDisableReason;
  readonly shadingRange: TemporalUpscalerThinGeometryShadingRange;
  readonly effectiveShadingRangeCode: 0 | 1 | 2 | 3;
  readonly coverageInputStatus: TemporalUpscalerThinGeometryCoverageInputStatus;
  readonly coverageBitWidth: 6 | 7 | 8;
  readonly useIntensityLineBit: boolean;
  readonly useTranslucencyBit: boolean;
  readonly maxRelaxationWeight: number;
  readonly minKeepLineContrast: number;
  readonly highContrastLineWeight: number;
  readonly errorMultiplier: number;
  readonly translucencyRejectionThreshold: number;
  readonly persistentCoverageBytes: number;
}

export interface TemporalUpscalerThinGeometryShaders {
  readonly measureCoverage: ShaderProgramId;
  readonly detectThinGeometry: ShaderProgramId;
  readonly weightRelaxation: ShaderProgramId;
  readonly moireMeasureThin: ShaderProgramId;
  readonly all: readonly ShaderProgramId[];
}

export interface TemporalUpscalerThinGeometryFramePackInput {
  readonly inW: number;
  readonly inH: number;
  readonly prevInW: number;
  readonly prevInH: number;
  readonly gbufferMode: 0 | 1 | 2;
  readonly historyValid: boolean;
  readonly prevUseIntensityLine?: boolean | undefined;
  readonly prevUseTranslucencyBit?: boolean | undefined;
  readonly hasSeparateTranslucency: boolean;
  readonly hasSeparateOpaqueScene: boolean;
  readonly hasMaterialInput: boolean;
  readonly hasUnclassifiedMaterialDraws: boolean;
  readonly frameIndex: number;
  readonly depthModel: readonly [number, number, number, number];
  readonly exposureScale: number;
  readonly transValidRect: readonly [number, number, number, number];
}

export function shadingRangeToCode(range: TemporalUpscalerThinGeometryShadingRange): 0 | 1 | 2 | 3 {
  if (range === 'foliage') return 0;
  if (range === 'foliage-and-hair') return 1;
  if (range === 'all') return 2;
  return 3;
}

export class TemporalUpscalerThinGeometryController {
  private readonly assets: KernelOwnedAssetApi;
  private readonly name: string;
  private readonly useCompute: boolean;
  private requested: boolean;
  private shadingRange: TemporalUpscalerThinGeometryShadingRange;
  private maxRelaxationWeight: number;
  private minKeepLineContrast: number;
  private highContrastLineWeight: number;
  private errorMultiplier: number;
  private lineFadeRate: number;
  private lineFadeRateInsideRegion: number;
  private translucencyRejectionThreshold: number;
  private shaders: TemporalUpscalerThinGeometryShaders | undefined;
  private dummyU32Tex: TextureId | undefined;
  private dummyRgba8Tex: TextureId | undefined;
  private dummyRgba16fTex: TextureId | undefined;
  private readonly thinParamsBufByView = new Map<string, BufferId>();
  private readonly thinParamsBytes = new Uint8Array(TEMPORAL_UPSCALER_THIN_PARAMS_BYTES);
  private readonly thinParamsU32 = new Uint32Array(this.thinParamsBytes.buffer);
  private readonly thinParamsI32 = new Int32Array(this.thinParamsBytes.buffer);
  private readonly thinParamsF32 = new Float32Array(this.thinParamsBytes.buffer);
  private lastCoverageInputStatus: TemporalUpscalerThinGeometryCoverageInputStatus = 'inactive';
  private lastPersistentCoverageBytes = 0;

  constructor(
    assets: KernelOwnedAssetApi,
    name: string,
    useCompute: boolean,
    requestedInitially: boolean,
    cfg: TemporalUpscalerThinGeometryConfigOptions = {},
  ) {
    this.assets = assets;
    this.name = name;
    this.useCompute = useCompute;
    this.requested = requestedInitially;
    this.shadingRange = cfg.thinGeometryShadingRange ?? 'varying';
    this.maxRelaxationWeight = cfg.thinGeometryMaxRelaxationWeight ?? 0.037;
    this.minKeepLineContrast = Math.max(0, Math.min(1, cfg.thinGeometryMinKeepLineContrast ?? 0.3));
    this.highContrastLineWeight = cfg.thinGeometryHighContrastLineWeight ?? 0.6;
    this.errorMultiplier = cfg.thinGeometryErrorMultiplier ?? 200.0;
    this.lineFadeRate = cfg.thinGeometryLineFadeRate ?? 0.1;
    this.lineFadeRateInsideRegion = cfg.thinGeometryLineFadeRateInsideRegion ?? 0.03;
    this.translucencyRejectionThreshold = Math.max(
      0,
      Math.min(1, cfg.thinGeometryTranslucencyRejectionThreshold ?? 0.6),
    );
  }

  isRequested(): boolean {
    return this.requested;
  }

  isActive(): boolean {
    return this.useCompute && this.requested;
  }

  getDisableReason(): TemporalUpscalerThinGeometryDisableReason {
    if (!this.requested) return 'disabled-by-config';
    if (!this.useCompute) return 'disabled-raster-fallback';
    return 'none';
  }

  setRequested(next: boolean): boolean {
    const prevActive = this.isActive();
    this.requested = next;
    if (!this.isActive()) {
      this.lastCoverageInputStatus = 'inactive';
      this.lastPersistentCoverageBytes = 0;
    }
    return prevActive !== this.isActive();
  }

  setShadingRange(range: TemporalUpscalerThinGeometryShadingRange): boolean {
    if (this.shadingRange === range) return false;
    this.shadingRange = range;
    return true;
  }

  getShadingRange(): TemporalUpscalerThinGeometryShadingRange {
    return this.shadingRange;
  }

  usesIntensityLineBit(): boolean {
    return this.minKeepLineContrast > 0;
  }

  usesTranslucencyBit(): boolean {
    return this.translucencyRejectionThreshold > 0;
  }

  setMinKeepLineContrast(value: number): boolean {
    const clamped = Math.max(0, Math.min(1, value));
    if (this.minKeepLineContrast === clamped) return false;
    this.minKeepLineContrast = clamped;
    return true;
  }

  getMinKeepLineContrast(): number {
    return this.minKeepLineContrast;
  }

  setTranslucencyRejectionThreshold(value: number): boolean {
    const clamped = Math.max(0, Math.min(1, value));
    if (this.translucencyRejectionThreshold === clamped) return false;
    this.translucencyRejectionThreshold = clamped;
    return true;
  }

  getTranslucencyRejectionThreshold(): number {
    return this.translucencyRejectionThreshold;
  }

  inspect(): TemporalUpscalerThinGeometryInspection {
    const active = this.isActive();
    const useIntensityLineBit = this.usesIntensityLineBit();
    const useTranslucencyBit = this.usesTranslucencyBit();
    const coverageBitWidth: 6 | 7 | 8 =
      useIntensityLineBit && useTranslucencyBit
        ? 6
        : useIntensityLineBit || useTranslucencyBit
          ? 7
          : 8;
    return {
      requested: this.requested,
      active,
      disableReason: this.getDisableReason(),
      shadingRange: this.shadingRange,
      effectiveShadingRangeCode: shadingRangeToCode(this.shadingRange),
      coverageInputStatus: active ? this.lastCoverageInputStatus : 'inactive',
      coverageBitWidth,
      useIntensityLineBit,
      useTranslucencyBit,
      maxRelaxationWeight: this.maxRelaxationWeight,
      minKeepLineContrast: this.minKeepLineContrast,
      highContrastLineWeight: this.highContrastLineWeight,
      errorMultiplier: this.errorMultiplier,
      translucencyRejectionThreshold: this.translucencyRejectionThreshold,
      persistentCoverageBytes: active ? this.lastPersistentCoverageBytes : 0,
    };
  }

  ensureShaders(): Result<TemporalUpscalerThinGeometryShaders, KernelError> {
    if (this.shaders !== undefined) return ok(this.shaders);
    const specs = [
      [
        'measureCoverage',
        TEMPORAL_UPSCALER_MEASURE_COVERAGE_WGSL,
        'temporal_upscaler_measure_coverage',
      ],
      [
        'detectThinGeometry',
        TEMPORAL_UPSCALER_DETECT_THIN_GEOMETRY_WGSL,
        'temporal_upscaler_detect_thin_geometry',
      ],
      [
        'weightRelaxation',
        TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL,
        'temporal_upscaler_weight_relaxation',
      ],
      [
        'moireMeasureThin',
        TEMPORAL_UPSCALER_MOIRE_MEASURE_THIN_WGSL,
        'temporal_upscaler_moire_measure',
      ],
    ] as const;
    const ids: ShaderProgramId[] = [];
    const byKey = new Map<string, ShaderProgramId>();
    for (const [key, code, entry] of specs) {
      const reg = this.assets.registerShaderProgram({
        code,
        computeEntryPoint: entry,
        layoutFamilyId: 0,
        label: `${this.name}.${key}`,
      });
      if (!reg.ok) {
        for (const id of ids) this.assets.destroyShaderProgram(id);
        return reg;
      }
      ids.push(reg.value);
      byKey.set(key, reg.value);
    }
    this.shaders = {
      measureCoverage: byKey.get('measureCoverage') ?? (0 as ShaderProgramId),
      detectThinGeometry: byKey.get('detectThinGeometry') ?? (0 as ShaderProgramId),
      weightRelaxation: byKey.get('weightRelaxation') ?? (0 as ShaderProgramId),
      moireMeasureThin: byKey.get('moireMeasureThin') ?? (0 as ShaderProgramId),
      all: ids,
    };
    return ok(this.shaders);
  }

  ensureDummyTextures(): {
    readonly dummyU32: TextureId;
    readonly dummyRgba8: TextureId;
    readonly dummyRgba16f: TextureId;
  } {
    if (this.dummyU32Tex === undefined) {
      const r = this.assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_R32_UINT,
          usage: GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING,
          label: `${this.name}.thin-dummy-u32`,
        },
        new Uint8Array(4),
      );
      this.dummyU32Tex = r.ok ? r.value : (0 as TextureId);
    }
    if (this.dummyRgba8Tex === undefined) {
      const r = this.assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING,
          label: `${this.name}.thin-dummy-rgba8`,
        },
        new Uint8Array(4),
      );
      this.dummyRgba8Tex = r.ok ? r.value : (0 as TextureId);
    }
    if (this.dummyRgba16fTex === undefined) {
      const r = this.assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING,
          label: `${this.name}.thin-dummy-rgba16f`,
        },
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0x3c]),
      );
      this.dummyRgba16fTex = r.ok ? r.value : (0 as TextureId);
    }
    return {
      dummyU32: this.dummyU32Tex,
      dummyRgba8: this.dummyRgba8Tex,
      dummyRgba16f: this.dummyRgba16fTex,
    };
  }

  ensureViewParamsBuf(viewKey: string, labelSuffix: string): BufferId {
    const existing = this.thinParamsBufByView.get(viewKey);
    if (existing !== undefined) return existing;
    const res = this.assets.createBuffer(
      {
        size: TEMPORAL_UPSCALER_THIN_PARAMS_BYTES,
        usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
        label: `${this.name}.${labelSuffix}thin-params`,
      },
      new Uint8Array(TEMPORAL_UPSCALER_THIN_PARAMS_BYTES),
    );
    const id = res.ok ? res.value : (0 as BufferId);
    this.thinParamsBufByView.set(viewKey, id);
    return id;
  }

  acquireCoverageSlot(
    historyPool: TemporalHistoryPool,
    coverageKey: string,
    scopeViewKey: string,
    labelSuffix: string,
    outW: number,
    outH: number,
    historyUsage: number,
    touch: boolean,
  ): TemporalHistorySlot | undefined {
    if (!this.isActive()) {
      this.lastPersistentCoverageBytes = 0;
      return undefined;
    }
    const res = historyPool.acquire(
      coverageKey,
      {
        width: outW,
        height: outH,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: historyUsage,
        labelPrefix: `${labelSuffix}temporal-upscaler-coverage-`,
        seedZeros: true,
      },
      scopeViewKey,
      touch,
    );
    if (!res.ok) {
      this.lastPersistentCoverageBytes = 0;
      return undefined;
    }
    this.lastPersistentCoverageBytes = outW * outH * 4 * 2;
    return res.value;
  }

  writeFrameParams(
    viewKey: string,
    labelSuffix: string,
    input: TemporalUpscalerThinGeometryFramePackInput,
  ): BufferId {
    const bufId = this.ensureViewParamsBuf(viewKey, labelSuffix);
    const u32 = this.thinParamsU32;
    const i32 = this.thinParamsI32;
    const f32 = this.thinParamsF32;
    this.thinParamsBytes.fill(0);

    u32[0] = Math.max(1, input.inW) >>> 0;
    u32[1] = Math.max(1, input.inH) >>> 0;
    u32[2] = Math.max(1, input.prevInW > 0 ? input.prevInW : input.inW) >>> 0;
    u32[3] = Math.max(1, input.prevInH > 0 ? input.prevInH : input.inH) >>> 0;
    u32[4] = shadingRangeToCode(this.shadingRange);
    u32[5] = input.gbufferMode;

    const useIntensityLine = this.usesIntensityLineBit();
    const useTransBit = this.usesTranslucencyBit();
    const prevUseLine = input.historyValid
      ? (input.prevUseIntensityLine ?? useIntensityLine)
      : useIntensityLine;
    const prevUseTrans = input.historyValid
      ? (input.prevUseTranslucencyBit ?? useTransBit)
      : useTransBit;
    let flags = 0;
    if (input.historyValid) flags |= 1;
    if (useIntensityLine) flags |= 2;
    if (useTransBit) flags |= 4;
    if (input.hasSeparateTranslucency) flags |= 8;
    if (input.hasMaterialInput) flags |= 16;
    if (prevUseLine) flags |= 32;
    if (prevUseTrans) flags |= 64;
    if (input.hasSeparateOpaqueScene) flags |= 256;
    u32[6] = flags >>> 0;
    u32[7] = input.frameIndex >>> 0;

    f32[8] = input.depthModel[0];
    f32[9] = input.depthModel[1];
    f32[10] = input.depthModel[2];
    f32[11] = input.depthModel[3];

    f32[12] = this.maxRelaxationWeight;
    f32[13] = this.minKeepLineContrast;
    f32[14] = this.highContrastLineWeight;
    f32[15] = this.errorMultiplier;

    f32[16] = this.lineFadeRate;
    f32[17] = this.lineFadeRateInsideRegion;
    f32[18] = this.translucencyRejectionThreshold;
    f32[19] = Math.max(input.exposureScale, 1e-6);

    i32[20] = input.transValidRect[0] | 0;
    i32[21] = input.transValidRect[1] | 0;
    i32[22] = input.transValidRect[2] | 0;
    i32[23] = input.transValidRect[3] | 0;

    if (!input.hasMaterialInput) {
      this.lastCoverageInputStatus = 'missing-material-input';
    } else if (input.hasUnclassifiedMaterialDraws) {
      this.lastCoverageInputStatus = 'unclassified-material';
    } else if (input.gbufferMode > 0) {
      this.lastCoverageInputStatus = 'deferred-gbuffer-with-forward-override';
    } else {
      this.lastCoverageInputStatus = 'forward-material-class';
    }

    this.assets.writeBuffer(bufId, 0, this.thinParamsBytes);
    return bufId;
  }

  private resolveGraphMaterialAndTransInputs(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    separateTransHandle: KernelGraphTextureHandle | undefined,
  ): Result<
    {
      readonly gbufferMode: 0 | 1 | 2;
      readonly hasMaterialInput: boolean;
      readonly matClassRef: KernelGraphTextureRef;
      readonly gbufNormRef: KernelGraphTextureRef;
      readonly gbufSpecRef: KernelGraphTextureRef;
      readonly gbufCtxRef: KernelGraphTextureRef;
      readonly sepTransRef: KernelGraphTextureRef;
    },
    KernelError
  > {
    const gbufNorm = targets.extras?.deferredGbufNormalPacked;
    const gbufSpec = targets.extras?.deferredGbufSpecular;
    const gbufCtx = targets.extras?.deferredGbufContext;
    const matClassExtra = targets.extras?.[TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY];
    const gbufferMode: 0 | 1 | 2 =
      gbufNorm === undefined ? 0 : gbufNorm.format === 'r32uint' ? 2 : 1;
    const hasMaterialInput = gbufNorm !== undefined || matClassExtra !== undefined;

    let dummyU32Handle: KernelGraphTextureHandle | undefined;
    const resolveOrDummyU32 = (
      ref: KernelGraphTextureRef | undefined,
    ): Result<KernelGraphTextureRef, KernelError> => {
      if (ref !== undefined) return ok(ref);
      if (dummyU32Handle !== undefined) return ok(dummyU32Handle);
      const r = builder.importTexture(
        `${this.name}.thin-dummy-u32`,
        { format: 'r32uint' },
        () => this.ensureDummyTextures().dummyU32,
      );
      if (r.ok) dummyU32Handle = r.value;
      return r;
    };

    const matClassRes: Result<KernelGraphTextureRef, KernelError> =
      matClassExtra !== undefined
        ? ok(matClassExtra)
        : builder.importTexture(
            `${this.name}.thin-dummy-mat`,
            { format: 'rgba8unorm' },
            () => this.ensureDummyTextures().dummyRgba8,
          );
    if (!matClassRes.ok) return matClassRes;
    const normRes = resolveOrDummyU32(gbufNorm);
    if (!normRes.ok) return normRes;
    const specRes = resolveOrDummyU32(gbufSpec);
    if (!specRes.ok) return specRes;
    const ctxRes = resolveOrDummyU32(gbufCtx);
    if (!ctxRes.ok) return ctxRes;
    const transRes: Result<KernelGraphTextureRef, KernelError> =
      separateTransHandle !== undefined
        ? ok(separateTransHandle)
        : builder.importTexture(
            `${this.name}.thin-dummy-trans`,
            { format: 'rgba16float' },
            () => this.ensureDummyTextures().dummyRgba16f,
          );
    if (!transRes.ok) return transRes;
    return ok({
      gbufferMode,
      hasMaterialInput,
      matClassRef: matClassRes.value,
      gbufNormRef: normRes.value,
      gbufSpecRef: specRes.value,
      gbufCtxRef: ctxRes.value,
      sepTransRef: transRes.value,
    });
  }

  installGraphPasses(opts: {
    readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    readonly targets: KernelPipelineTargets;
    readonly linearSampler: SamplerId;
    readonly temporalUpscalerParamsBufHandle: KernelGraphBufferHandle;
    readonly opaqueIn: KernelGraphTextureRef;
    readonly separateTransHandle: KernelGraphTextureHandle | undefined;
    readonly dilatedCurrent: KernelGraphTextureHandle;
    readonly dilateEdge: KernelGraphTextureHandle;
    readonly decimate: KernelGraphTextureHandle;
    readonly opaqueGuide: KernelGraphTextureHandle;
    readonly depthView: KernelGraphTextureRef;
    readonly coverageRead: KernelGraphTextureHandle;
    readonly coverageWrite: KernelGraphTextureHandle;
    readonly getFrameExtent: () => readonly [number, number];
    readonly getTemporalUpscalerParamsBufId: (frame: KernelStandardPipelineFrame) => BufferId;
    readonly prepareFrameThinParams: (
      frame: KernelStandardPipelineFrame,
      gbufferMode: 0 | 1 | 2,
      hasMaterialInput: boolean,
    ) => BufferId;
  }): Result<
    {
      readonly thinGeometryRelaxed: KernelGraphTextureHandle;
      readonly moireMeasureThinShader: ShaderProgramId;
    },
    KernelError
  > {
    const shRes = this.ensureShaders();
    if (!shRes.ok) return shRes;
    const sh = shRes.value;

    const inRes = this.resolveGraphMaterialAndTransInputs(
      opts.builder,
      opts.targets,
      opts.separateTransHandle,
    );
    if (!inRes.ok) return inRes;
    const {
      gbufferMode,
      hasMaterialInput,
      matClassRef,
      gbufNormRef,
      gbufSpecRef,
      gbufCtxRef,
      sepTransRef,
    } = inRes.value;

    let activeThinBufId: BufferId = 0 as BufferId;
    const thinBufRes = opts.builder.importBuffer(`${this.name}.thin-params-buf`, (frame) => {
      activeThinBufId = opts.prepareFrameThinParams(frame, gbufferMode, hasMaterialInput);
      return activeThinBufId;
    });
    if (!thinBufRes.ok) return thinBufRes;
    const thinParamsBufHandle = thinBufRes.value;

    const descriptor = {
      format: 'rgba8unorm' as const,
      ...temporalUpscalerInputSize(opts.targets),
    };
    const currCovRes = opts.builder.createTexture(
      'temporal-upscaler-thin-current-coverage',
      descriptor,
    );
    if (!currCovRes.ok) return currCovRes;
    const detectedThinRes = opts.builder.createTexture(
      'temporal-upscaler-thin-detected',
      descriptor,
    );
    if (!detectedThinRes.ok) return detectedThinRes;
    const detectedCovRes = opts.builder.createTexture(
      'temporal-upscaler-thin-coverage-detected',
      descriptor,
    );
    if (!detectedCovRes.ok) return detectedCovRes;
    const relaxedThinRes = opts.builder.createTexture('temporal-upscaler-thin-relaxed', descriptor);
    if (!relaxedThinRes.ok) return relaxedThinRes;

    const currentCoverage = currCovRes.value;
    const detectedThin = detectedThinRes.value;
    const detectedCov = detectedCovRes.value;
    const relaxedThin = relaxedThinRes.value;

    // Stage 1: temporal-upscaler-measure-coverage (8x8)
    let mcBg: BindingSetId = 0 as BindingSetId;
    const mcPass = opts.builder.addComputePass('temporal-upscaler-measure-coverage', {
      textureReads: [matClassRef, gbufNormRef, gbufSpecRef, gbufCtxRef],
      textureWrites: [currentCoverage],
      bufferReads: [thinParamsBufHandle],
      prepare(frame, res) {
        activeThinBufId = opts.prepareFrameThinParams(frame, gbufferMode, hasMaterialInput);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, matClassRef);
        res.bindTexture(b, 1, gbufNormRef);
        res.bindTexture(b, 2, gbufSpecRef);
        res.bindTexture(b, 3, gbufCtxRef);
        b.bindBuffer(4, activeThinBufId);
        res.bindTexture(b, 5, currentCoverage);
        mcBg = b.finish();
      },
      encode(pass) {
        const [w, h] = opts.getFrameExtent();
        pass.dispatch(sh.measureCoverage, mcBg, 0, 0, Math.ceil(w / 8), Math.ceil(h / 8), 1);
      },
    });
    if (!mcPass.ok) return mcPass;

    // Stage 2: temporal-upscaler-detect-thin-geometry (16x16)
    let dtBg: BindingSetId = 0 as BindingSetId;
    const dtPass = opts.builder.addComputePass('temporal-upscaler-detect-thin-geometry', {
      textureReads: [
        currentCoverage,
        opts.coverageRead,
        opts.dilatedCurrent,
        opts.dilateEdge,
        opts.decimate,
        opts.opaqueGuide,
        opts.depthView,
        opts.opaqueIn,
      ],
      textureWrites: [detectedThin, detectedCov],
      bufferReads: [opts.temporalUpscalerParamsBufHandle, thinParamsBufHandle],
      prepare(frame, res) {
        activeThinBufId = opts.prepareFrameThinParams(frame, gbufferMode, hasMaterialInput);
        const temporalUpscalerBufId = opts.getTemporalUpscalerParamsBufId(frame);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, currentCoverage);
        res.bindTexture(b, 1, opts.coverageRead);
        res.bindTexture(b, 2, opts.dilatedCurrent);
        res.bindTexture(b, 3, opts.dilateEdge);
        res.bindTexture(b, 4, opts.decimate);
        res.bindTexture(b, 5, opts.opaqueGuide);
        res.bindTexture(b, 6, opts.depthView);
        b.bindBuffer(7, temporalUpscalerBufId);
        b.bindBuffer(8, activeThinBufId);
        res.bindTexture(b, 9, detectedThin);
        res.bindTexture(b, 10, detectedCov);
        res.bindTexture(b, 11, opts.opaqueIn);
        dtBg = b.finish();
      },
      encode(pass) {
        const [w, h] = opts.getFrameExtent();
        pass.dispatch(sh.detectThinGeometry, dtBg, 0, 0, Math.ceil(w / 16), Math.ceil(h / 16), 1);
      },
    });
    if (!dtPass.ok) return dtPass;

    // Stage 3: temporal-upscaler-weight-relaxation (8x8)
    let wrBg: BindingSetId = 0 as BindingSetId;
    const wrPass = opts.builder.addComputePass('temporal-upscaler-weight-relaxation', {
      textureReads: [opts.opaqueIn, sepTransRef, detectedThin, detectedCov],
      textureWrites: [relaxedThin, opts.coverageWrite],
      bufferReads: [thinParamsBufHandle],
      prepare(frame, res) {
        activeThinBufId = opts.prepareFrameThinParams(frame, gbufferMode, hasMaterialInput);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, opts.opaqueIn);
        res.bindTexture(b, 1, sepTransRef);
        res.bindTexture(b, 2, detectedThin);
        res.bindTexture(b, 3, detectedCov);
        b.bindBuffer(4, activeThinBufId);
        res.bindTexture(b, 5, relaxedThin);
        res.bindTexture(b, 6, opts.coverageWrite);
        wrBg = b.finish();
      },
      encode(pass) {
        const [w, h] = opts.getFrameExtent();
        pass.dispatch(sh.weightRelaxation, wrBg, 0, 0, Math.ceil(w / 8), Math.ceil(h / 8), 1);
      },
    });
    if (!wrPass.ok) return wrPass;

    return ok({
      thinGeometryRelaxed: relaxedThin,
      moireMeasureThinShader: sh.moireMeasureThin,
    });
  }

  getResidentAuxiliaryResourceCount(): number {
    let count = this.thinParamsBufByView.size;
    if (this.dummyU32Tex !== undefined) count += 1;
    if (this.dummyRgba8Tex !== undefined) count += 1;
    if (this.dummyRgba16fTex !== undefined) count += 1;
    return count;
  }

  releaseAuxiliaryResources(viewKey?: string): number {
    if (viewKey !== undefined) {
      const buf = this.thinParamsBufByView.get(viewKey);
      if (buf === undefined) return 0;
      this.assets.destroyBuffer(buf);
      this.thinParamsBufByView.delete(viewKey);
      return 1;
    }
    let released = 0;
    for (const buf of this.thinParamsBufByView.values()) {
      this.assets.destroyBuffer(buf);
      released += 1;
    }
    this.thinParamsBufByView.clear();
    if (this.dummyU32Tex !== undefined) {
      this.assets.destroyTexture(this.dummyU32Tex);
      this.dummyU32Tex = undefined;
      released += 1;
    }
    if (this.dummyRgba8Tex !== undefined) {
      this.assets.destroyTexture(this.dummyRgba8Tex);
      this.dummyRgba8Tex = undefined;
      released += 1;
    }
    if (this.dummyRgba16fTex !== undefined) {
      this.assets.destroyTexture(this.dummyRgba16fTex);
      this.dummyRgba16fTex = undefined;
      released += 1;
    }
    this.lastPersistentCoverageBytes = 0;
    return released;
  }

  dispose(): void {
    if (this.shaders !== undefined) {
      for (const id of this.shaders.all) this.assets.destroyShaderProgram(id);
      this.shaders = undefined;
    }
    this.releaseAuxiliaryResources();
  }
}
