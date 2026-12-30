// Stage 23.5 diagnostics: material-classification coverage evidence, temporal coverage history,
// velocity-reprojected previous-coverage landing coordinate, actual thinParams decoding & binding
// verification, R-packed vs G-auxiliary coverage separation, and strict per-field missing provenance.

import type { FrameModel, WorkEntry } from './frame-model';
import type { ReplaySession } from './replay/session';
import type {
  TemporalUpscalerDecodedParams,
  TemporalUpscalerReplayedStageTexels,
  TemporalUpscalerValueProvenance,
} from './temporal-upscaler-diagnostics';

export type TemporalUpscalerDiagMaterialClassLabel =
  | 'none'
  | 'unlit'
  | 'regular-lit'
  | 'two-sided-foliage'
  | 'hair'
  | 'unclassified-custom'
  | 'missing';

export interface TemporalUpscalerDecodedThinParams {
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly prevInputWidth: number;
  readonly prevInputHeight: number;
  readonly shadingRangeCode: number;
  readonly gbufferMode: number;
  readonly flags: number;
  readonly frameRandom: number;
  readonly historyValid: boolean;
  readonly useIntensityLine: boolean;
  readonly useTranslucencyBit: boolean;
  readonly hasSeparateTranslucency: boolean;
  readonly hasMaterialInput: boolean;
  readonly prevUseIntensityLine: boolean;
  readonly prevUseTranslucencyBit: boolean;
  readonly hasSeparateOpaque: boolean;
  readonly coverageBitWidth: 6 | 7 | 8;
  readonly maxRelaxationWeight: number;
  readonly minKeepLineContrast: number;
  readonly highContrastLineWeight: number;
  readonly errorMultiplier: number;
  readonly lineFadeRate: number;
  readonly lineFadeRateInsideRegion: number;
  readonly translucencyRejectionThreshold: number;
  readonly exposureScale: number;
  readonly transValidRect: readonly [number, number, number, number];
  readonly bindingsVerified: boolean;
}

export interface TemporalUpscalerPixelStage235FieldProvenance {
  readonly currentCoverage: TemporalUpscalerValueProvenance;
  readonly previousCoverageLanding: TemporalUpscalerValueProvenance;
  readonly previousCoverage: TemporalUpscalerValueProvenance;
  readonly historyCoverageOutput: TemporalUpscalerValueProvenance;
  readonly thinGeometry: TemporalUpscalerValueProvenance;
  readonly clampBox: TemporalUpscalerValueProvenance;
}

export interface TemporalUpscalerPixelStage235Trace {
  readonly thinGeometryActive: boolean;
  readonly thinGeometryState: 'feature-disabled' | 'active-measured' | 'active-evidence-missing';
  readonly materialClassCode: number | null;
  readonly materialClassLabel: TemporalUpscalerDiagMaterialClassLabel;
  readonly encodedMaterialCoverage: number | null;
  readonly currentDilatedCoverage: number | null;
  readonly previousCoverageSamplePx: readonly [number, number] | null;
  readonly previousCoverageOffScreen: boolean | null;
  readonly previousCoverageRawByte: number | null;
  readonly previousCoverageDecoded: number | null;
  readonly updatedHistoryCoverageRawByte: number | null;
  readonly updatedHistoryCoverage: number | null;
  readonly auxiliaryUnpackedCoverageG: number | null;
  readonly hadTranslucencyBit: boolean | null;
  readonly highContrastLineBit: boolean | null;
  readonly sameDistribution: boolean | null;
  readonly pixelAnimationExcluded: boolean | null;
  readonly historyRelaxationWeight: number | null;
  readonly relaxationAboveGate: boolean | null;
  readonly isClusterHoleRegion: boolean | null;
  readonly clampBoxEnergyRgb: readonly [number, number, number] | null;
  readonly clampMinFactor: number | null;
  readonly clampDeltaRgb: readonly [number, number, number] | null;
  readonly fieldProvenance: TemporalUpscalerPixelStage235FieldProvenance;
  readonly provenance: TemporalUpscalerValueProvenance;
}

export function decodeThinMaterialClassCode(code: number): TemporalUpscalerDiagMaterialClassLabel {
  const c = Math.round(code);
  if (c === 0) return 'none';
  if (c === 1) return 'unlit';
  if (c === 2) return 'regular-lit';
  if (c === 3) return 'two-sided-foliage';
  if (c === 4) return 'hair';
  if (c === 5) return 'unclassified-custom';
  return 'missing';
}

export function decodeThinGeometryEncodedByte(byteVal: number): {
  readonly weight: number;
  readonly isClusterHoleRegion: boolean;
} {
  const b = Math.max(0, Math.min(255, Math.round(byteVal)));
  return {
    weight: (b >>> 1) / 127.0,
    isClusterHoleRegion: (b & 1) !== 0,
  };
}

export function decodeThinCoverageByte(
  byteVal: number,
  useIntensityLine: boolean,
  useTranslucencyBit: boolean,
): {
  readonly coverage: number;
  readonly highContrastLine: boolean;
  readonly hadTranslucency: boolean;
} {
  const b = Math.max(0, Math.min(255, Math.round(byteVal)));
  if (useIntensityLine && useTranslucencyBit) {
    return {
      coverage: (b >>> 2) / 63.0,
      highContrastLine: (b & 1) !== 0,
      hadTranslucency: (b & 2) !== 0,
    };
  }
  if (useIntensityLine) {
    return {
      coverage: (b >>> 1) / 127.0,
      highContrastLine: (b & 1) !== 0,
      hadTranslucency: false,
    };
  }
  if (useTranslucencyBit) {
    return {
      coverage: (b >>> 1) / 127.0,
      highContrastLine: false,
      hadTranslucency: (b & 1) !== 0,
    };
  }
  return {
    coverage: b / 255.0,
    highContrastLine: false,
    hadTranslucency: false,
  };
}

function resolveCoverageBitWidth(useLine: boolean, useTrans: boolean): 6 | 7 | 8 {
  if (useLine && useTrans) return 6;
  return useLine || useTrans ? 7 : 8;
}

function decodeThinFlagsWord(flags: number) {
  const historyValid = (flags & 1) !== 0;
  const useIntensityLine = (flags & 2) !== 0;
  const useTranslucencyBit = (flags & 4) !== 0;
  return {
    historyValid,
    useIntensityLine,
    useTranslucencyBit,
    hasSeparateTranslucency: (flags & 8) !== 0,
    hasMaterialInput: (flags & 16) !== 0,
    prevUseIntensityLine: historyValid ? (flags & 32) !== 0 : useIntensityLine,
    prevUseTranslucencyBit: historyValid ? (flags & 64) !== 0 : useTranslucencyBit,
    hasSeparateOpaque: (flags & 256) !== 0,
    coverageBitWidth: resolveCoverageBitWidth(useIntensityLine, useTranslucencyBit),
  };
}

export function decodeThinParamsBuffer(
  bytes: Uint8Array,
  bindingsVerified = true,
): TemporalUpscalerDecodedThinParams | null {
  if (bytes.byteLength < 96) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, 96);
  const flags = dv.getUint32(24, true);
  return {
    inputWidth: Math.max(1, dv.getUint32(0, true)),
    inputHeight: Math.max(1, dv.getUint32(4, true)),
    prevInputWidth: Math.max(1, dv.getUint32(8, true)),
    prevInputHeight: Math.max(1, dv.getUint32(12, true)),
    shadingRangeCode: dv.getUint32(16, true),
    gbufferMode: dv.getUint32(20, true),
    flags,
    frameRandom: dv.getUint32(28, true),
    ...decodeThinFlagsWord(flags),
    maxRelaxationWeight: dv.getFloat32(48, true),
    minKeepLineContrast: dv.getFloat32(52, true),
    highContrastLineWeight: dv.getFloat32(56, true),
    errorMultiplier: dv.getFloat32(60, true),
    lineFadeRate: dv.getFloat32(64, true),
    lineFadeRateInsideRegion: dv.getFloat32(68, true),
    translucencyRejectionThreshold: dv.getFloat32(72, true),
    exposureScale: dv.getFloat32(76, true),
    transValidRect: [
      dv.getInt32(80, true),
      dv.getInt32(84, true),
      dv.getInt32(88, true),
      dv.getInt32(92, true),
    ],
    bindingsVerified,
  };
}

function findLastEntryPointWork(model: FrameModel, entryPoint: string): WorkEntry | undefined {
  let found: WorkEntry | undefined;
  for (const w of model.works) {
    if (w.pipeline.shaders.some((s) => s.entryPoint === entryPoint)) found = w;
  }
  return found;
}

function resolveParentTexId(model: FrameModel, id: string): string {
  const entry = model.resources.find((e) => e.resourceId === id);
  if (entry?.kind === 'texture-view' || entry?.kind === 'textureView') {
    const descObj = entry.descriptor as {
      readonly sourceHandleId?: string;
      readonly textureHandleId?: string;
    } | null;
    const texId = descObj?.sourceHandleId ?? descObj?.textureHandleId;
    if (texId !== undefined) return texId;
  }
  return id;
}

function boundTexAt(model: FrameModel, work: WorkEntry | undefined, idx: number): string | null {
  const b = work?.bindings.find((x) => x.groupIndex === 0 && x.binding === idx);
  return b ? resolveParentTexId(model, String(b.resourceId)) : null;
}

function verifyThinStageBindings(
  model: FrameModel,
  measureWork: WorkEntry | undefined,
  detectWork: WorkEntry | undefined,
  relaxWork: WorkEntry | undefined,
): boolean {
  if (!detectWork) return false;
  const detectCurr = boundTexAt(model, detectWork, 0);
  const detectPrev = boundTexAt(model, detectWork, 1);
  const detectThinOut = boundTexAt(model, detectWork, 9);
  const detectCovOut = boundTexAt(model, detectWork, 10);
  if (!detectCurr || !detectPrev || !detectThinOut || !detectCovOut) return false;
  if (measureWork && boundTexAt(model, measureWork, 5) !== detectCurr) return false;
  if (!relaxWork) return true;
  const relaxTrans = boundTexAt(model, relaxWork, 1);
  const relaxThinIn = boundTexAt(model, relaxWork, 2);
  const relaxCovIn = boundTexAt(model, relaxWork, 3);
  const relaxThinOut = boundTexAt(model, relaxWork, 5);
  const relaxCovOut = boundTexAt(model, relaxWork, 6);
  return (
    relaxTrans !== null &&
    relaxThinIn === detectThinOut &&
    relaxCovIn === detectCovOut &&
    relaxThinOut !== null &&
    relaxCovOut !== null
  );
}

export async function replayStage235ThinParams(
  model: FrameModel,
  session: ReplaySession,
): Promise<TemporalUpscalerDecodedThinParams | null> {
  const measureWork = findLastEntryPointWork(model, 'temporal_upscaler_measure_coverage');
  const detectWork = findLastEntryPointWork(model, 'temporal_upscaler_detect_thin_geometry');
  const relaxWork = findLastEntryPointWork(model, 'temporal_upscaler_weight_relaxation');
  const targetWork = relaxWork ?? detectWork ?? measureWork;
  if (!targetWork) return null;
  const bindingIdx = targetWork === detectWork ? 8 : 4;
  const b = targetWork.bindings.find((x) => x.groupIndex === 0 && x.binding === bindingIdx);
  if (!b) return null;
  const resEntry = model.resources.find((r) => r.resourceId === String(b.resourceId));
  const descSize = Number(
    (resEntry?.descriptor as { readonly size?: unknown } | undefined)?.size ?? 96,
  );
  const offset = (b.bufferOffset ?? 0) + (b.dynamicOffset ?? 0);
  const size = b.bufferSize ?? Math.min(96, Math.max(96, descSize - offset));
  const readRes = await session.readAtWorks([
    {
      resourceId: String(b.resourceId),
      workIndex: targetWork.workIndex,
      subresource: { offset, size },
    },
  ]);
  if (!readRes.ok || !readRes.value[0]?.ok) return null;
  const verified = verifyThinStageBindings(model, measureWork, detectWork, relaxWork);
  return decodeThinParamsBuffer(readRes.value[0].value.bytes, verified);
}

function readStageRgbaStrict(
  stage: TemporalUpscalerReplayedStageTexels | null | undefined,
  x: number,
  y: number,
): readonly [number, number, number, number] | null {
  if (!stage || stage.unseeded || stage.width <= 0 || stage.height <= 0) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const ix = Math.trunc(x);
  const iy = Math.trunc(y);
  if (ix < 0 || iy < 0 || ix >= stage.width || iy >= stage.height) return null;
  const o = (iy * stage.width + ix) * 4;
  if (o + 3 >= stage.rgba.length) return null;
  return [
    stage.rgba[o] ?? 0,
    stage.rgba[o + 1] ?? 0,
    stage.rgba[o + 2] ?? 0,
    stage.rgba[o + 3] ?? 0,
  ];
}

function readClampStageTaps(
  clampEnergyStage: TemporalUpscalerReplayedStageTexels | null | undefined,
  clampDeltaStage: TemporalUpscalerReplayedStageTexels | null | undefined,
  inPxX: number,
  inPxY: number,
) {
  const energyTap = readStageRgbaStrict(clampEnergyStage, inPxX, inPxY);
  const deltaTap = readStageRgbaStrict(clampDeltaStage, inPxX, inPxY);
  const clampBoxEnergyRgb: readonly [number, number, number] | null = energyTap
    ? [energyTap[0], energyTap[1], energyTap[2]]
    : null;
  const clampMinFactor = energyTap ? energyTap[3] : null;
  const clampDeltaRgb: readonly [number, number, number] | null = deltaTap
    ? [deltaTap[0], deltaTap[1], deltaTap[2]]
    : null;
  const provenance: TemporalUpscalerValueProvenance =
    energyTap !== null && deltaTap !== null ? 'measured' : 'missing';
  return { clampBoxEnergyRgb, clampMinFactor, clampDeltaRgb, provenance };
}

function decodeCurrentMaterialTap(currCovTap: readonly [number, number, number, number] | null): {
  readonly matCode: number | null;
  readonly matLabel: TemporalUpscalerDiagMaterialClassLabel;
  readonly encodedMaterialCoverage: number | null;
  readonly provenance: TemporalUpscalerValueProvenance;
} {
  const hasMaterialInput = currCovTap !== null && currCovTap[3] > 0.5;
  if (!currCovTap || !hasMaterialInput) {
    return {
      matCode: null,
      matLabel: 'missing',
      encodedMaterialCoverage: null,
      provenance: 'missing',
    };
  }
  const matCode = Math.round(currCovTap[1] * 255);
  return {
    matCode,
    matLabel: decodeThinMaterialClassCode(matCode),
    encodedMaterialCoverage: currCovTap[0],
    provenance: 'measured',
  };
}

function computeSkyRotationalMotionUv(
  uvX: number,
  uvY: number,
  params: TemporalUpscalerDecodedParams,
): readonly [number, number] {
  const m = params.rotationalClipToPrevClip;
  const pz = params.projectionZ;
  if (!m || m.length < 16 || !pz) return [0, 0];
  const ndcX = uvX * 2.0 - 1.0;
  const ndcY = 1.0 - uvY * 2.0;
  const dmZ = params.depthModel?.[2] ?? 0;
  const farD = dmZ > 0 ? dmZ : 1e4;
  const viewZ = -farD;
  const w = pz[2] * viewZ + pz[3];
  const cx = ndcX * w;
  const cy = ndcY * w;
  const cz = pz[0] * viewZ + pz[1];
  const rx = (m[0] ?? 1) * cx + (m[4] ?? 0) * cy + (m[8] ?? 0) * cz + (m[12] ?? 0) * w;
  const ry = (m[1] ?? 0) * cx + (m[5] ?? 1) * cy + (m[9] ?? 0) * cz + (m[13] ?? 0) * w;
  const rw = (m[3] ?? 0) * cx + (m[7] ?? 0) * cy + (m[11] ?? 0) * cz + (m[15] ?? 1) * w;
  if (Math.abs(rw) < 1e-6) return [0, 0];
  const skyPrevUvX = (rx / rw) * 0.5 + 0.5;
  const skyPrevUvY = 0.5 - (ry / rw) * 0.5;
  return [uvX - skyPrevUvX, uvY - skyPrevUvY];
}

function resolvePreviousCoverageReprojection(args: {
  readonly params: TemporalUpscalerDecodedParams;
  readonly thinParams: TemporalUpscalerDecodedThinParams | null | undefined;
  readonly inPxX: number;
  readonly inPxY: number;
  readonly dilatedStage: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly decimateStage: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly previousCoverageStage: TemporalUpscalerReplayedStageTexels | null | undefined;
}) {
  const tp = args.thinParams;
  if (!tp?.bindingsVerified) {
    return {
      samplePx: null,
      offScreen: null,
      rawByte: null,
      decoded: null,
      landingProv: 'missing' as TemporalUpscalerValueProvenance,
      valueProv: 'missing' as TemporalUpscalerValueProvenance,
    };
  }
  if (
    args.inPxX < 0 ||
    args.inPxY < 0 ||
    args.inPxX >= tp.inputWidth ||
    args.inPxY >= tp.inputHeight
  ) {
    return {
      samplePx: null,
      offScreen: null,
      rawByte: null,
      decoded: null,
      landingProv: 'missing' as TemporalUpscalerValueProvenance,
      valueProv: 'missing' as TemporalUpscalerValueProvenance,
    };
  }
  const dilTuple = readStageRgbaStrict(args.dilatedStage, args.inPxX, args.inPxY);
  const decTap = readStageRgbaStrict(args.decimateStage, args.inPxX, args.inPxY);
  if (!dilTuple || !decTap) {
    return {
      samplePx: null,
      offScreen: null,
      rawByte: null,
      decoded: null,
      landingProv: 'missing' as TemporalUpscalerValueProvenance,
      valueProv: 'missing' as TemporalUpscalerValueProvenance,
    };
  }
  const uvX = (Math.trunc(args.inPxX) + 0.5) / Math.max(1, tp.inputWidth);
  const uvY = (Math.trunc(args.inPxY) + 0.5) / Math.max(1, tp.inputHeight);
  const [motionX, motionY] =
    dilTuple[2] < 0
      ? computeSkyRotationalMotionUv(uvX, uvY, args.params)
      : [dilTuple[0], dilTuple[1]];
  const prevUvX = uvX - motionX;
  const prevUvY = uvY - motionY;
  const decMask = Math.round(decTap[2] * 255);
  const isOffScreen =
    !tp.historyValid ||
    (decMask & 0x01) !== 0 ||
    prevUvX < 0 ||
    prevUvY < 0 ||
    prevUvX > 1 ||
    prevUvY > 1;
  if (isOffScreen) {
    return {
      samplePx: null,
      offScreen: true,
      rawByte: null,
      decoded: null,
      landingProv: 'derived' as TemporalUpscalerValueProvenance,
      valueProv: (tp.historyValid ? 'derived' : 'missing') as TemporalUpscalerValueProvenance,
    };
  }
  const prevStageW = args.previousCoverageStage?.width ?? tp.prevInputWidth;
  const prevStageH = args.previousCoverageStage?.height ?? tp.prevInputHeight;
  const maxPxX = Math.max(1, Math.min(tp.prevInputWidth, Math.max(1, prevStageW))) - 1;
  const maxPxY = Math.max(1, Math.min(tp.prevInputHeight, Math.max(1, prevStageH))) - 1;
  const px = Math.max(0, Math.min(maxPxX, Math.floor(prevUvX * tp.prevInputWidth)));
  const py = Math.max(0, Math.min(maxPxY, Math.floor(prevUvY * tp.prevInputHeight)));
  const prevTap = readStageRgbaStrict(args.previousCoverageStage, px, py);
  if (!prevTap) {
    return {
      samplePx: [px, py] as const,
      offScreen: false,
      rawByte: null,
      decoded: null,
      landingProv: 'derived' as TemporalUpscalerValueProvenance,
      valueProv: 'missing' as TemporalUpscalerValueProvenance,
    };
  }
  const rawByte = Math.round(prevTap[0] * 255);
  const dec = decodeThinCoverageByte(rawByte, tp.prevUseIntensityLine, tp.prevUseTranslucencyBit);
  return {
    samplePx: [px, py] as const,
    offScreen: false,
    rawByte,
    decoded: dec.coverage,
    landingProv: 'derived' as TemporalUpscalerValueProvenance,
    valueProv: 'measured' as TemporalUpscalerValueProvenance,
  };
}

function decodeOutputCoverageTap(
  outCovTap: readonly [number, number, number, number] | null,
  thinParams: TemporalUpscalerDecodedThinParams | null | undefined,
) {
  if (!outCovTap || !thinParams?.bindingsVerified) {
    return {
      updatedHistoryCoverageRawByte: null,
      updatedHistoryCoverage: null,
      auxiliaryUnpackedCoverageG: null,
      hadTranslucencyBit: null,
      highContrastLineBit: null,
      sameDistribution: null,
      pixelAnimationExcluded: null,
      provenance: 'missing' as TemporalUpscalerValueProvenance,
    };
  }
  const rawByte = Math.round(outCovTap[0] * 255);
  const dec = decodeThinCoverageByte(
    rawByte,
    thinParams.useIntensityLine,
    thinParams.useTranslucencyBit,
  );
  return {
    updatedHistoryCoverageRawByte: rawByte,
    updatedHistoryCoverage: dec.coverage,
    auxiliaryUnpackedCoverageG: outCovTap[1],
    hadTranslucencyBit: dec.hadTranslucency,
    highContrastLineBit: dec.highContrastLine,
    sameDistribution: outCovTap[2] > 0.5,
    pixelAnimationExcluded: outCovTap[3] > 0.5,
    provenance: 'measured' as TemporalUpscalerValueProvenance,
  };
}

function decodeStrictThinGeometryTap(
  thinTap: readonly [number, number, number, number] | null,
  thinParams: TemporalUpscalerDecodedThinParams | null | undefined,
) {
  if (!thinTap || !thinParams?.bindingsVerified) {
    return {
      currentDilatedCoverage: null,
      historyRelaxationWeight: null,
      relaxationAboveGate: null,
      isClusterHoleRegion: null,
      provenance: 'missing' as TemporalUpscalerValueProvenance,
    };
  }
  const dec = decodeThinGeometryEncodedByte(thinTap[0] * 255);
  return {
    currentDilatedCoverage: thinTap[1],
    historyRelaxationWeight: dec.weight,
    relaxationAboveGate: dec.weight > 1.0 / 127.0,
    isClusterHoleRegion: dec.isClusterHoleRegion,
    provenance: 'measured' as TemporalUpscalerValueProvenance,
  };
}

function buildDisabledStage235Trace(
  clamp: ReturnType<typeof readClampStageTaps>,
): TemporalUpscalerPixelStage235Trace {
  return {
    thinGeometryActive: false,
    thinGeometryState: 'feature-disabled',
    materialClassCode: null,
    materialClassLabel: 'missing',
    encodedMaterialCoverage: null,
    currentDilatedCoverage: null,
    previousCoverageSamplePx: null,
    previousCoverageOffScreen: null,
    previousCoverageRawByte: null,
    previousCoverageDecoded: null,
    updatedHistoryCoverageRawByte: null,
    updatedHistoryCoverage: null,
    auxiliaryUnpackedCoverageG: null,
    hadTranslucencyBit: null,
    highContrastLineBit: null,
    sameDistribution: null,
    pixelAnimationExcluded: null,
    historyRelaxationWeight: 0,
    relaxationAboveGate: false,
    isClusterHoleRegion: false,
    clampBoxEnergyRgb: clamp.clampBoxEnergyRgb,
    clampMinFactor: clamp.clampMinFactor,
    clampDeltaRgb: clamp.clampDeltaRgb,
    fieldProvenance: {
      currentCoverage: 'derived',
      previousCoverageLanding: 'derived',
      previousCoverage: 'derived',
      historyCoverageOutput: 'derived',
      thinGeometry: 'derived',
      clampBox: clamp.provenance,
    },
    provenance: clamp.provenance,
  };
}

export function buildPixelStage235Trace(args: {
  readonly params: TemporalUpscalerDecodedParams;
  readonly thinParams?: TemporalUpscalerDecodedThinParams | null | undefined;
  readonly inPxX: number;
  readonly inPxY: number;
  readonly dilatedStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly decimateStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly currentCoverageStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly previousCoverageStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly historyCoverageOutputStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly thinGeometryStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly clampEnergyStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
  readonly clampDeltaStage?: TemporalUpscalerReplayedStageTexels | null | undefined;
}): TemporalUpscalerPixelStage235Trace {
  const clamp = readClampStageTaps(
    args.clampEnergyStage,
    args.clampDeltaStage,
    args.inPxX,
    args.inPxY,
  );
  if (!args.params.thinGeometryEnabled) {
    return buildDisabledStage235Trace(clamp);
  }

  const tpValid = Boolean(args.thinParams?.bindingsVerified);
  const currCovTap = tpValid
    ? readStageRgbaStrict(args.currentCoverageStage, args.inPxX, args.inPxY)
    : null;
  const outCovTap = tpValid
    ? readStageRgbaStrict(args.historyCoverageOutputStage, args.inPxX, args.inPxY)
    : null;
  const thinTap = tpValid
    ? readStageRgbaStrict(args.thinGeometryStage, args.inPxX, args.inPxY)
    : null;

  const mat = decodeCurrentMaterialTap(currCovTap);
  const prevReproj = resolvePreviousCoverageReprojection({
    params: args.params,
    thinParams: args.thinParams,
    inPxX: args.inPxX,
    inPxY: args.inPxY,
    dilatedStage: args.dilatedStage,
    decimateStage: args.decimateStage,
    previousCoverageStage: args.previousCoverageStage,
  });
  const outCov = decodeOutputCoverageTap(outCovTap, args.thinParams);
  const thin = decodeStrictThinGeometryTap(thinTap, args.thinParams);

  const prevSatisfied = prevReproj.offScreen === true || prevReproj.valueProv === 'measured';
  const allActiveMeasured =
    mat.provenance === 'measured' &&
    thin.provenance === 'measured' &&
    outCov.provenance === 'measured' &&
    prevSatisfied;
  const provenance: TemporalUpscalerValueProvenance = allActiveMeasured ? 'measured' : 'missing';

  return {
    thinGeometryActive: true,
    thinGeometryState: allActiveMeasured ? 'active-measured' : 'active-evidence-missing',
    materialClassCode: mat.matCode,
    materialClassLabel: mat.matLabel,
    encodedMaterialCoverage: mat.encodedMaterialCoverage,
    currentDilatedCoverage: thin.currentDilatedCoverage,
    previousCoverageSamplePx: prevReproj.samplePx,
    previousCoverageOffScreen: prevReproj.offScreen,
    previousCoverageRawByte: prevReproj.rawByte,
    previousCoverageDecoded: prevReproj.decoded,
    updatedHistoryCoverageRawByte: outCov.updatedHistoryCoverageRawByte,
    updatedHistoryCoverage: outCov.updatedHistoryCoverage,
    auxiliaryUnpackedCoverageG: outCov.auxiliaryUnpackedCoverageG,
    hadTranslucencyBit: outCov.hadTranslucencyBit,
    highContrastLineBit: outCov.highContrastLineBit,
    sameDistribution: outCov.sameDistribution,
    pixelAnimationExcluded: outCov.pixelAnimationExcluded,
    historyRelaxationWeight: thin.historyRelaxationWeight,
    relaxationAboveGate: thin.relaxationAboveGate,
    isClusterHoleRegion: thin.isClusterHoleRegion,
    clampBoxEnergyRgb: clamp.clampBoxEnergyRgb,
    clampMinFactor: clamp.clampMinFactor,
    clampDeltaRgb: clamp.clampDeltaRgb,
    fieldProvenance: {
      currentCoverage: mat.provenance,
      previousCoverageLanding: prevReproj.landingProv,
      previousCoverage: prevReproj.valueProv,
      historyCoverageOutput: outCov.provenance,
      thinGeometry: thin.provenance,
      clampBox: clamp.provenance,
    },
    provenance,
  };
}
