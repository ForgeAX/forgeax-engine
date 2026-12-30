import type { BatchReadRequest, FrameModel, ReplaySession, WorkEntry } from './index.js';
import { summarizePasses } from './pass-summary.js';
import type {
  TemporalUpscalerDecodedParams,
  TemporalUpscalerFrameDiagnosticGrid,
  TemporalUpscalerReplayedStageTexels,
  TemporalUpscalerValueProvenance,
} from './temporal-upscaler-diagnostics.js';

export const TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY = 0x03ffc005;
export const TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN = 0x7f7f7f7f;
export const TEMPORAL_UPSCALER_DIAG_ZERO_JACOBIAN = 0x7f7f7f7f;
export const TEMPORAL_UPSCALER_DIAG_RF_BOUNDARY_MASK = 0x03ffffff;
export const TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN = 0x04000000;
export const TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED = 0x08000000;
export const TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM = 0x10000000;
export const TEMPORAL_UPSCALER_DIAG_RF_FLAG_HOLE_FILLED = 0x20000000;
export const TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED = 0x40000000;
export const TEMPORAL_UPSCALER_DIAG_RF_FLAG_TRUSTED_JACOBIAN = 0x80000000;

const SCENE_VELOCITY_BIAS = 32767.0 / 65535.0;
const SCENE_VELOCITY_SCALE = 0.2495;
const SCENE_VELOCITY_INVALID = 0xffffffff;

export interface TemporalUpscalerStage232BufferReadbacks {
  readonly atomicPathActive: boolean;
  readonly atomicInputExtent: readonly [number, number] | null;
  readonly prevAtomicsByteLength: number | null;
  readonly prevAtomicsWords: Uint32Array | null;
  readonly dilateReprojectionFieldWords: Uint32Array | null;
  readonly consumedReprojectionFieldWords: Uint32Array | null;
  readonly analyzeParams: TemporalUpscalerDecodedParams | null;
  readonly analyzePrevTemporalResourceId: string | null;
  readonly reconstructPrevTemporalResourceId: string | null;
  readonly reprojectionFieldStage: TemporalUpscalerReplayedStageTexels | null;
}

export interface TemporalUpscalerPixelOcclusionReprojectionTrace {
  readonly atomicPathActive: boolean;
  readonly atomicInputExtent: readonly [number, number] | null;
  readonly prevAtomicsByteLength: number | null;
  readonly winningAtomicWordSlice0: number | null;
  readonly winningAtomicWordSlice1: number | null;
  readonly winningPrevClosestDeviceZ: number | null;
  readonly decodedHoleFillPixelVelocity: readonly [number, number] | null;
  readonly originalDilatedVectorEncoded: number | null;
  readonly originalDilatedMotionUv: readonly [number, number] | null;
  readonly consumedVectorEncoded: number | null;
  readonly consumedBaseMotionUv: readonly [number, number] | null;
  readonly holeFillActive: boolean | null;
  readonly parallaxDisoccluded: boolean | null;
  readonly resurrectedFieldOverridden: boolean | null;
  readonly trustedJacobian: boolean | null;
  readonly consumedEncodedJacobian: number | null;
  readonly decodedJacobian2x2: readonly [number, number, number, number] | null;
  readonly consumedEncodedBoundary: number | null;
  readonly decodedBoundaryOffset: readonly [number, number] | null;
  readonly decodedBoundaryVector: readonly [number, number] | null;
  readonly appliedBoundaryDilateOffset: readonly [number, number];
  readonly shiftedInputPixel: readonly [number, number];
  readonly correctedPreviousUv: readonly [number, number];
  readonly kernelUpscaleCorrection: number;
  readonly effectiveInputToHistoryFactor: number;
  readonly guidePreviousUv: readonly [number, number];
  readonly moirePreviousXY: readonly [number, number] | null;
  readonly coverageInputPixel: readonly [number, number] | null;
}

export function decodeEncodedVelocityWord(word: number): readonly [number, number] | null {
  const u = word >>> 0;
  if (u === 0 || u === SCENE_VELOCITY_INVALID) return null;
  const ux = (u & 0xffff) / 65535.0;
  const uy = ((u >>> 16) & 0xffff) / 65535.0;
  const cx = (ux - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  const cy = (uy - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  return [cx * Math.abs(cx) * 0.25, cy * Math.abs(cy) * -0.25];
}

export function decodeEncodedJacobianWord(
  encoded: number,
): readonly [number, number, number, number] {
  const u = encoded >>> 0;
  const dec = (byteVal: number) => {
    const r = byteVal * (2.0 / 127.0) - 2.0;
    return r * Math.abs(r) * 0.5;
  };
  return [dec(u & 0xff), dec((u >>> 8) & 0xff), dec((u >>> 16) & 0xff), dec((u >>> 24) & 0xff)];
}

export function computeJacobianUpscaleFactor(j: readonly [number, number, number, number]): number {
  const ex = 1.0 + j[0];
  const ey = j[1];
  const sx = j[2];
  const sy = 1.0 + j[3];
  return Math.sqrt(Math.max(ex * ex + ey * ey, 1.0) * Math.max(sx * sx + sy * sy, 1.0));
}

export function decodeEncodedBoundaryWord(encoded: number): {
  readonly offset: readonly [number, number];
  readonly boundary: readonly [number, number];
} {
  const m = (encoded >>> 0) & TEMPORAL_UPSCALER_DIAG_RF_BOUNDARY_MASK;
  const ox = (m & 3) - 1;
  const oy = ((m >>> 2) & 3) - 1;
  const bx = ((m >>> 4) & 0x7ff) - 1024;
  const by = ((m >>> 15) & 0x7ff) - 1024;
  const clamp1 = (v: number) => Math.min(1, Math.max(-1, v));
  return {
    offset: [ox, oy],
    boundary: [clamp1(bx / 1023.0), clamp1(by / 1023.0)],
  };
}

export function isHistoryPixelWithinOffsetBoundaryCpu(
  dInputKO: readonly [number, number],
  boundary: readonly [number, number],
  historyToInputFactor: number,
): boolean {
  const sbX = Object.is(boundary[0], -0) || boundary[0] < 0 ? 1 : 0;
  const sbY = Object.is(boundary[1], -0) || boundary[1] < 0 ? 1 : 0;
  const kcx = 0.5 - sbX;
  const kcy = 0.5 - sbY;
  const brx = boundary[0] - kcx + dInputKO[0] + kcx * historyToInputFactor;
  const bry = boundary[1] - kcy + dInputKO[1] + kcy * historyToInputFactor;
  return brx * boundary[0] + bry * boundary[1] > 0;
}

function unhalf16(bits: number): number {
  const h = bits & 0xffff;
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x3ff;
  if (exp === 0) return sign * 2 ** -14 * (mant / 1024);
  if (exp === 31) return mant === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + mant / 1024);
}

export function decodeHoleFillPolarVelocity(encoded18: number): readonly [number, number] {
  const u = encoded18 >>> 0;
  const iLen = u & 8191;
  const iAngle = (u >>> 13) & 31;
  const len = iLen / 32.0;
  const angle = (iAngle * 2.0 * Math.PI) / 32.0 - Math.PI;
  return [Math.cos(angle) * len, Math.sin(angle) * len];
}

export function prevAtomicBufferIndexCpu(
  px: number,
  py: number,
  slice: number,
  extW: number,
  extH: number,
): number {
  const tilesX = Math.ceil(extW / 8);
  const tilesY = Math.ceil(extH / 8);
  const tx = Math.floor(px / 8);
  const ty = Math.floor(py / 8);
  return ((slice * tilesY + ty) * tilesX + tx) * 64 + (py % 8) * 8 + (px % 8);
}

function findEntryWork(model: FrameModel, needle: string): WorkEntry | undefined {
  for (let i = model.works.length - 1; i >= 0; i--) {
    const w = model.works[i];
    if (!w) continue;
    const matched = w.pipeline.shaders.some((s) => {
      const ep = s.entryPoint ?? '';
      return ep === needle || ep === `${needle}_fragment` || ep.startsWith(`${needle}_`);
    });
    if (matched) return w;
  }
  return undefined;
}

function resolveParentResourceId(model: FrameModel, handleId: string): string {
  const entry = model.resources.find((r) => r.resourceId === handleId);
  if (entry?.kind === 'texture-view' || entry?.kind === 'textureView') {
    const descObj = entry.descriptor as {
      readonly sourceHandleId?: string;
      readonly textureHandleId?: string;
    } | null;
    const parentId = descObj?.sourceHandleId ?? descObj?.textureHandleId;
    if (parentId !== undefined) return String(parentId);
  }
  return handleId;
}

function unwrapCreateDesc(entry: FrameModel['resources'][number] | undefined):
  | {
      readonly label?: string;
      readonly size?: number;
    }
  | undefined {
  const raw = entry?.descriptor as
    | {
        readonly label?: string;
        readonly size?: number;
        readonly desc?: { readonly label?: string; readonly size?: number };
      }
    | null
    | undefined;
  return raw?.desc ?? raw ?? undefined;
}

function bufferByteSize(model: FrameModel, resourceId: string): number {
  const entry = model.resources.find((r) => r.resourceId === resourceId);
  const desc = unwrapCreateDesc(entry);
  return typeof desc?.size === 'number' ? desc.size : 0;
}

function resourceLabel(model: FrameModel, resourceId: string): string {
  const entry = model.resources.find((r) => r.resourceId === resourceId);
  const desc = unwrapCreateDesc(entry);
  return desc?.label ?? resourceId;
}

function copyToUint32Array(bytes: Uint8Array): Uint32Array {
  const alignedLen = Math.floor(bytes.byteLength / 4) * 4;
  const copy = new Uint8Array(alignedLen);
  copy.set(bytes.subarray(0, alignedLen));
  return new Uint32Array(copy.buffer);
}

function buildRfReplayedStage(
  model: FrameModel,
  reconstruct: WorkEntry,
  consumedRfWords: Uint32Array | null,
  rfResId: string,
  inW: number,
  inH: number,
): TemporalUpscalerReplayedStageTexels | null {
  if (consumedRfWords === null || consumedRfWords.length < inW * inH * 4) return null;
  const rgba = new Float32Array(inW * inH * 4);
  for (let i = 0; i < inW * inH * 4; i++) {
    rgba[i] = consumedRfWords[i] ?? 0;
  }
  const passEntry = summarizePasses(model).find((p) => p.passIndex === reconstruct.passIndex);
  const ep =
    reconstruct.pipeline.shaders.find((s) => s.entryPoint !== 'temporal_upscaler_fullscreen')
      ?.entryPoint ?? 'temporal_upscaler_reconstruct';
  return {
    width: inW,
    height: inH,
    format: 'rgba32uint',
    resourceId: rfResId,
    textureLabel: resourceLabel(model, rfResId),
    workIndex: reconstruct.workIndex,
    passLabel: passEntry?.label ?? `pass#${reconstruct.passIndex}`,
    entryPoint: ep,
    binding: { group: 0, binding: 20 },
    unseeded: false,
    rgba,
  };
}

function decodeStage232BatchResults(
  reqs: readonly { key: string; resId: string; totalBytes: number }[],
  results: readonly (
    | { readonly ok: true; readonly value: { readonly bytes: Uint8Array } }
    | { readonly ok: false }
  )[],
  hasDilateWork: boolean,
  decodeParamsFn: (bytes: Uint8Array) => TemporalUpscalerDecodedParams,
) {
  let analyzeParams: TemporalUpscalerDecodedParams | null = null;
  let prevAtomicsWords: Uint32Array | null = null;
  let prevAtomicsBytes: number | null = null;
  let dilateRfWords: Uint32Array | null = null;
  let consumedRfWords: Uint32Array | null = null;
  let rfResId = '';

  for (let i = 0; i < reqs.length; i++) {
    const entry = reqs[i];
    const res = results[i];
    if (!entry || !res?.ok) continue;
    if (entry.key === 'analyzeParams') {
      analyzeParams = decodeParamsFn(res.value.bytes);
      continue;
    }
    const words = copyToUint32Array(res.value.bytes);
    if (entry.key === 'prevAtomics' && words.length >= 2) {
      prevAtomicsWords = words;
      prevAtomicsBytes = entry.totalBytes;
    } else if (entry.key === 'dilateRf' && hasDilateWork && words.length >= 4) {
      dilateRfWords = words;
    } else if (entry.key === 'reconRf' && hasDilateWork && words.length >= 4) {
      consumedRfWords = words;
      rfResId = entry.resId;
    }
  }
  return {
    analyzeParams,
    prevAtomicsWords,
    prevAtomicsBytes,
    dilateRfWords,
    consumedRfWords,
    rfResId,
  };
}

export async function replayStage232Buffers(
  model: FrameModel,
  reconstruct: WorkEntry,
  params: TemporalUpscalerDecodedParams,
  session: ReplaySession,
  decodeParamsFn: (bytes: Uint8Array) => TemporalUpscalerDecodedParams,
): Promise<TemporalUpscalerStage232BufferReadbacks> {
  const clearWork = findEntryWork(model, 'temporal_upscaler_clear_prev');
  const dilateWork = findEntryWork(model, 'temporal_upscaler_dilate');
  const analyzeWork = findEntryWork(model, 'temporal_upscaler_analyze');

  const analyzePrevBind = analyzeWork?.bindings.find((b) => b.groupIndex === 0 && b.binding === 4);
  const reconPrevBind = reconstruct.bindings.find((b) => b.groupIndex === 0 && b.binding === 3);
  const analyzePrevId = analyzePrevBind
    ? resolveParentResourceId(model, String(analyzePrevBind.resourceId))
    : null;
  const reconPrevId = reconPrevBind
    ? resolveParentResourceId(model, String(reconPrevBind.resourceId))
    : null;

  const reqs: { key: string; req: BatchReadRequest; resId: string; totalBytes: number }[] = [];
  const pushBufRead = (
    key: string,
    work: WorkEntry | undefined,
    bindingIndex: number,
    maxBytes?: number,
  ) => {
    const b = work?.bindings.find((x) => x.groupIndex === 0 && x.binding === bindingIndex);
    if (!work || !b) return;
    const resId = String(b.resourceId);
    const totalBytes = bufferByteSize(model, resId);
    if (totalBytes < 4) return;
    const offset = (b.bufferOffset ?? 0) + (b.dynamicOffset ?? 0);
    const avail = Math.max(0, totalBytes - offset);
    if (avail < 4) return;
    const size = Math.min(avail, maxBytes ?? avail, b.bufferSize ?? avail);
    reqs.push({
      key,
      resId,
      totalBytes,
      req: {
        resourceId: resId,
        workIndex: work.workIndex,
        subresource: { offset, size },
      },
    });
  };

  pushBufRead('analyzeParams', analyzeWork, 8, 336);
  pushBufRead('prevAtomics', analyzeWork, 19);
  pushBufRead('dilateRf', dilateWork, 20);
  pushBufRead('reconRf', reconstruct, 20);

  const out = reqs.length > 0 ? await session.readAtWorks(reqs.map((r) => r.req)) : null;
  const parsed = decodeStage232BatchResults(
    reqs,
    out?.ok ? out.value : [],
    dilateWork !== undefined,
    decodeParamsFn,
  );
  const inW = Math.max(1, Math.round(params.inputSize[0]));
  const inH = Math.max(1, Math.round(params.inputSize[1]));
  const hasClearPass =
    clearWork !== undefined ||
    summarizePasses(model).some(
      (p) => p.label === 'temporal-upscaler-clear-prev-textures' && p.workRange !== null,
    );
  return {
    atomicPathActive: hasClearPass && parsed.prevAtomicsWords !== null,
    atomicInputExtent:
      parsed.prevAtomicsWords !== null ? (params.atomicInputExtent ?? [inW, inH]) : null,
    prevAtomicsByteLength: parsed.prevAtomicsBytes,
    prevAtomicsWords: parsed.prevAtomicsWords,
    dilateReprojectionFieldWords: parsed.dilateRfWords,
    consumedReprojectionFieldWords: parsed.consumedRfWords,
    analyzeParams: parsed.analyzeParams,
    analyzePrevTemporalResourceId: analyzePrevId,
    reconstructPrevTemporalResourceId: reconPrevId,
    reprojectionFieldStage: buildRfReplayedStage(
      model,
      reconstruct,
      parsed.consumedRfWords,
      parsed.rfResId,
      inW,
      inH,
    ),
  };
}

function resolveBoundaryDilateOffsetCpu(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  encBoundary: number,
  dInputKO: readonly [number, number],
  inW: number,
  histW: number,
): readonly [number, number] {
  if (
    !grid.params.reprojectionFieldEnabled ||
    grid.params.hasCoverage ||
    encBoundary === TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY
  ) {
    return [0, 0];
  }
  const decB = decodeEncodedBoundaryWord(encBoundary);
  if (decB.offset[0] === 0 && decB.offset[1] === 0) return [0, 0];
  const within = isHistoryPixelWithinOffsetBoundaryCpu(
    dInputKO,
    decB.boundary,
    inW / Math.max(1, histW),
  );
  return within ? decB.offset : [-decB.offset[0], -decB.offset[1]];
}

export function evaluateConsumedMotionFromStage232(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  inW: number,
  inH: number,
  inPxX: number,
  inPxY: number,
  curUvX: number,
  curUvY: number,
  histW: number,
  dilatedTuple: readonly [number, number, number, number],
): {
  readonly matched: boolean;
  readonly jacobian: readonly [number, number, number, number] | null;
  readonly jacobianProvenance: TemporalUpscalerValueProvenance;
  readonly effMotionX: number;
  readonly effMotionY: number;
  readonly boundaryDilateOffset: readonly [number, number];
  readonly shiftedInputPixel: readonly [number, number];
  readonly upscaleCorrection: number;
  readonly rfWord: readonly [number, number, number, number] | null;
} | null {
  const words = grid.stage232?.consumedReprojectionFieldWords ?? null;
  if (!words || words.length < inW * inH * 4) return null;
  const centerBase = (inPxY * inW + inPxX) * 4;
  const c2 = words[centerBase + 2] ?? 0;
  if ((c2 & 0x03fffff0) === 0) return null;

  const dInputKO: readonly [number, number] = [
    Math.min(0.5, Math.max(-0.5, curUvX * inW - (inPxX + 0.5))),
    Math.min(0.5, Math.max(-0.5, curUvY * inH - (inPxY + 0.5))),
  ];
  const [bOffX, bOffY] = resolveBoundaryDilateOffsetCpu(
    grid,
    c2 & TEMPORAL_UPSCALER_DIAG_RF_BOUNDARY_MASK,
    dInputKO,
    inW,
    histW,
  );
  const shiftedX = Math.min(inW - 1, Math.max(0, inPxX + bOffX));
  const shiftedY = Math.min(inH - 1, Math.max(0, inPxY + bOffY));
  const jCoordX = dInputKO[0] - bOffX;
  const jCoordY = dInputKO[1] - bOffY;

  const sBase = (shiftedY * inW + shiftedX) * 4;
  const w0 = words[sBase] ?? 0;
  const w1 = words[sBase + 1] ?? 0;
  const w2 = words[sBase + 2] ?? 0;
  const w3 = words[sBase + 3] ?? 0;

  const decBase = decodeEncodedVelocityWord(w0);
  const baseMx = decBase ? decBase[0] : dilatedTuple[0];
  const baseMy = decBase ? decBase[1] : dilatedTuple[1];

  let jac: readonly [number, number, number, number] | null = null;
  let corrX = 0;
  let corrY = 0;
  let upscaleCorr = 1.0;
  if (grid.params.reprojectionFieldEnabled) {
    jac = decodeEncodedJacobianWord(w1);
    corrX = (jac[0] * jCoordX + jac[2] * jCoordY) / Math.max(1, inW);
    corrY = (jac[1] * jCoordX + jac[3] * jCoordY) / Math.max(1, inH);
    upscaleCorr = 1.0 / Math.max(computeJacobianUpscaleFactor(jac), 1.0);
  }

  return {
    matched: true,
    jacobian: jac,
    jacobianProvenance: grid.params.reprojectionFieldEnabled ? 'measured' : 'derived',
    effMotionX: baseMx + corrX,
    effMotionY: baseMy + corrY,
    boundaryDilateOffset: [bOffX, bOffY],
    shiftedInputPixel: [shiftedX, shiftedY],
    upscaleCorrection: upscaleCorr,
    rfWord: [w0, w1, w2, w3],
  };
}

export function evaluateAnalyzeAndReconstructLayoutMatch(
  grid: TemporalUpscalerFrameDiagnosticGrid,
): boolean | null {
  const s232 = grid.stage232;
  if (!s232) return null;
  if (
    s232.analyzePrevTemporalResourceId === null ||
    s232.reconstructPrevTemporalResourceId === null ||
    s232.analyzeParams === null
  ) {
    return null;
  }
  if (s232.analyzePrevTemporalResourceId !== s232.reconstructPrevTemporalResourceId) {
    return false;
  }
  const ap = s232.analyzeParams;
  const rp = grid.params;
  return (
    ap.dilatedPrev === rp.dilatedPrev &&
    Math.round(ap.previousInputSize[0]) === Math.round(rp.previousInputSize[0]) &&
    Math.round(ap.previousInputSize[1]) === Math.round(rp.previousInputSize[1]) &&
    Math.round(ap.outputSize[0]) === Math.round(rp.outputSize[0]) &&
    Math.round(ap.outputSize[1]) === Math.round(rp.outputSize[1]) &&
    Math.abs(ap.previousJitterUv[0] - rp.previousJitterUv[0]) <= 1e-6 &&
    Math.abs(ap.previousJitterUv[1] - rp.previousJitterUv[1]) <= 1e-6
  );
}

function loadPrevTemporalTap(
  stage: TemporalUpscalerReplayedStageTexels,
  x: number,
  y: number,
  validW: number,
  validH: number,
): {
  readonly motionUv: readonly [number, number];
  readonly viewDepth: number;
  readonly validDepth: boolean;
  readonly motionValid: boolean;
} {
  const cx = Math.min(Math.max(0, validW - 1), Math.max(0, Math.trunc(x)));
  const cy = Math.min(Math.max(0, validH - 1), Math.max(0, Math.trunc(y)));
  const base = (cy * stage.width + cx) * 4;
  const mx = stage.rgba[base] ?? 0;
  const my = stage.rgba[base + 1] ?? 0;
  const pz = stage.rgba[base + 2] ?? -1;
  const pw = stage.rgba[base + 3] ?? 2;
  return {
    motionUv: [mx, my],
    viewDepth: pz >= 0 ? Math.max(0, 2 ** pz - 1) : 0,
    validDepth: pz >= 0,
    motionValid: (pw >= 4.0 ? pw - 4.0 : pw) < 2.0,
  };
}

function convertFromDeviceZCpu(
  deviceZ: number,
  dm: readonly [number, number, number, number],
  pz: readonly [number, number, number, number] | undefined,
): number {
  if (pz && Math.abs(pz[0]) + Math.abs(pz[1]) >= 1e-12) {
    const denom = pz[0] - deviceZ * pz[2];
    if (Math.abs(denom) >= 1e-12) {
      return Math.max((pz[1] - deviceZ * pz[3]) / denom, 1e-6);
    }
  }
  return dm[2] > 0 ? Math.max(dm[2] * (1.0 - deviceZ), 1e-6) : 1.0 / Math.max(deviceZ, 1e-6);
}

function projectClipRow(
  c2p: readonly number[],
  row: number,
  x: number,
  y: number,
  z: number,
  w: number,
): number {
  return (
    (c2p[row] ?? 0) * x +
    (c2p[row + 4] ?? 0) * y +
    (c2p[row + 8] ?? 0) * z +
    (c2p[row + 12] ?? 0) * w
  );
}

function expectedPrevDepthCpu(
  uv: readonly [number, number],
  currDepth: number,
  dm: readonly [number, number, number, number],
  pz: readonly [number, number, number, number] | undefined,
  c2p: readonly number[] | undefined,
  rfWord: readonly [number, number, number, number] | null,
): number {
  if (rfWord !== null && ((rfWord[2] ?? 0) & 0x03fffff0) !== 0) {
    const lo16 = ((rfWord[3] ?? 0) >>> 0) & 0xffff;
    const prevDeviceZ = dm[2] > 0 ? lo16 / 65535.0 : unhalf16(lo16);
    return convertFromDeviceZCpu(prevDeviceZ, dm, pz);
  }
  if (!pz || Math.abs(pz[0]) + Math.abs(pz[1]) < 1e-12 || !c2p || c2p.length < 16) {
    return currDepth;
  }
  const vz = -currDepth;
  const clipZ = pz[0] * vz + pz[1];
  const clipW = pz[2] * vz + pz[3];
  const clipX = (uv[0] * 2.0 - 1.0) * clipW;
  const clipY = (1.0 - uv[1] * 2.0) * clipW;
  const pZ = projectClipRow(c2p, 2, clipX, clipY, clipZ, clipW);
  const pW = projectClipRow(c2p, 3, clipX, clipY, clipZ, clipW);
  if (Math.abs(pW) < 1e-6 || Math.abs(pW) >= 1e30) return currDepth;
  if (dm[2] > 0 || Math.abs(pz[2]) < 0.5) {
    return convertFromDeviceZCpu(Math.min(1.99, Math.max(0.0, pZ / pW)), dm, pz);
  }
  return pW > 1e-4 && pW < 1e30 ? pW : currDepth;
}

function evalInvalidDepthParallaxCpu(
  prevStage: TemporalUpscalerReplayedStageTexels,
  reconPrevUv: readonly [number, number],
  reconMotionUv: readonly [number, number],
  appliedPrevJitter: readonly [number, number],
  prevValidSize: readonly [number, number],
  velScale: readonly [number, number],
): boolean {
  const px = Math.floor((reconPrevUv[0] + appliedPrevJitter[0]) * prevValidSize[0]);
  const py = Math.floor((reconPrevUv[1] + appliedPrevJitter[1]) * prevValidSize[1]);
  const prevBg = loadPrevTemporalTap(prevStage, px, py, prevValidSize[0], prevValidSize[1]);
  const bgSpeed = Math.hypot(reconMotionUv[0] * velScale[0], reconMotionUv[1] * velScale[1]);
  const prevSpeed = Math.hypot(prevBg.motionUv[0] * velScale[0], prevBg.motionUv[1] * velScale[1]);
  return !prevBg.validDepth || (prevBg.motionValid && prevSpeed < 0.25 && bgSpeed < 0.25);
}

function computeDepthErrAbsCpu(
  dm: readonly [number, number, number, number],
  expDepth: number,
): number {
  const radius = dm[0] * expDepth + dm[1];
  if (dm[2] > 0) return Math.abs(radius * 2.0);
  const invFar = 2.0 / Math.max(expDepth, 1e-6) - 1.0 / Math.max(expDepth + radius * 2.0, 1e-6);
  return Math.abs(expDepth - 1.0 / Math.max(invFar, 1e-6));
}

function evalValidDepthParallaxCpu(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  prevStage: TemporalUpscalerReplayedStageTexels,
  reconCurrUv: readonly [number, number],
  reconPrevUv: readonly [number, number],
  reconMotionUv: readonly [number, number],
  appliedPrevJitter: readonly [number, number],
  prevValidSize: readonly [number, number],
  velScale: readonly [number, number],
  viewDepth: number,
  depthEdge: boolean,
  rfWord: readonly [number, number, number, number] | null,
): boolean {
  const posX = (reconPrevUv[0] + appliedPrevJitter[0]) * prevValidSize[0] - 0.5;
  const posY = (reconPrevUv[1] + appliedPrevJitter[1]) * prevValidSize[1] - 0.5;
  const bx = Math.floor(posX);
  const by = Math.floor(posY);
  const fx = posX - bx;
  const fy = posY - by;
  const speed = Math.hypot(reconMotionUv[0] * velScale[0], reconMotionUv[1] * velScale[1]);
  const sNear = loadPrevTemporalTap(
    prevStage,
    bx + (fx >= 0.5 ? 1 : 0),
    by + (fy >= 0.5 ? 1 : 0),
    prevValidSize[0],
    prevValidSize[1],
  );
  if (!sNear.validDepth && depthEdge && speed < 0.25) return true;
  const dm = grid.params.depthModel ?? [0, 0, 0, 1];
  const expDepth = expectedPrevDepthCpu(
    reconCurrUv,
    viewDepth,
    dm,
    grid.params.projectionZ,
    grid.params.clipToPrevClip,
    rfWord,
  );
  const depthErrAbs = computeDepthErrAbsCpu(dm, expDepth);
  const coarsePrev = velScale[0] > prevValidSize[0] * 1.05 || velScale[1] > prevValidSize[1] * 1.05;
  if (!sNear.validDepth && !coarsePrev) return false;

  const taps: readonly [number, number, number][] = [
    [0, 0, (1 - fx) * (1 - fy)],
    [1, 0, fx * (1 - fy)],
    [0, 1, (1 - fx) * fy],
    [1, 1, fx * fy],
  ];
  let mask = 0;
  for (const [ox, oy, w] of taps) {
    const tap = loadPrevTemporalTap(
      prevStage,
      bx + ox,
      by + oy,
      prevValidSize[0],
      prevValidSize[1],
    );
    if (!tap.validDepth || !tap.motionValid) continue;
    const eps = Math.max(
      (dm[0] * tap.viewDepth + dm[1]) * 6.0 + depthErrAbs,
      Math.max(0.005, expDepth * 0.005),
    );
    const depthRej = Math.min(1, Math.max(0, 2.0 - Math.abs(tap.viewDepth - expDepth) / eps));
    const vDiff = Math.hypot(
      (tap.motionUv[0] - reconMotionUv[0]) * velScale[0],
      (tap.motionUv[1] - reconMotionUv[1]) * velScale[1],
    );
    mask += w * Math.max(depthRej, Math.min(1, Math.max(0, 1.0 - vDiff * 4.0)));
  }
  return mask >= 0.5;
}

function isSeededStage(
  stage: TemporalUpscalerReplayedStageTexels | null | undefined,
): stage is TemporalUpscalerReplayedStageTexels {
  return stage !== null && stage !== undefined && !stage.unseeded;
}

function hasAnySeededReconstructOutput(grid: TemporalUpscalerFrameDiagnosticGrid): boolean {
  return (
    isSeededStage(grid.colorOutput) ||
    isSeededStage(grid.metadataOutput) ||
    isSeededStage(grid.resolvedOutput)
  );
}

function isInsideUnitUv(uv: readonly [number, number]): boolean {
  return uv[0] >= 0 && uv[0] < 1 && uv[1] >= 0 && uv[1] < 1;
}

export function evaluateReconstructParallaxAcceptance(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  reconCurrUv: readonly [number, number],
  reconPrevUv: readonly [number, number],
  reconMotionUv: readonly [number, number],
  appliedPrevJitter: readonly [number, number],
  prevValidSize: readonly [number, number],
  velScale: readonly [number, number],
  viewDepth: number,
  validDepth: boolean,
  motionValid: boolean,
  depthEdge: boolean,
  resurrected: boolean,
  rfWord: readonly [number, number, number, number] | null,
  measuredAtlasFlags?:
    | { readonly disoccluded?: boolean; readonly resurrected?: boolean }
    | undefined,
): { readonly accepted: boolean | null; readonly provenance: TemporalUpscalerValueProvenance } {
  if (!grid.params.historyValid) {
    return { accepted: null, provenance: 'missing' };
  }
  if (measuredAtlasFlags?.resurrected === true) {
    return { accepted: true, provenance: 'measured' };
  }
  if (measuredAtlasFlags?.disoccluded !== undefined) {
    return { accepted: !measuredAtlasFlags.disoccluded, provenance: 'measured' };
  }
  if (!hasAnySeededReconstructOutput(grid)) {
    return { accepted: null, provenance: 'missing' };
  }
  if (!isInsideUnitUv(reconPrevUv) || !motionValid) {
    return { accepted: false, provenance: 'derived' };
  }
  if (resurrected) {
    return { accepted: true, provenance: isSeededStage(grid.decision) ? 'measured' : 'derived' };
  }
  const prevStage = grid.previousTemporal;
  if (!isSeededStage(prevStage)) {
    return { accepted: null, provenance: 'missing' };
  }
  if (!validDepth) {
    return {
      accepted: evalInvalidDepthParallaxCpu(
        prevStage,
        reconPrevUv,
        reconMotionUv,
        appliedPrevJitter,
        prevValidSize,
        velScale,
      ),
      provenance: 'derived',
    };
  }
  return {
    accepted: evalValidDepthParallaxCpu(
      grid,
      prevStage,
      reconCurrUv,
      reconPrevUv,
      reconMotionUv,
      appliedPrevJitter,
      prevValidSize,
      velScale,
      viewDepth,
      depthEdge,
      rfWord,
    ),
    provenance: 'derived',
  };
}

function readFieldWordAt(words: Uint32Array | null, minLen: number, idx: number): number | null {
  if (!words || words.length < minLen) return null;
  return words[idx] ?? null;
}

function selectWinningPrevAtomicSample(
  atomics: Uint32Array | null,
  atomicExt: readonly [number, number] | null,
  inW: number,
  inH: number,
  shiftedInputPixel: readonly [number, number],
  origMotion: readonly [number, number] | null,
  consMotion: readonly [number, number] | null,
  isOrtho: boolean,
): {
  winWord0: number | null;
  winWord1: number | null;
  winPrevZ: number | null;
  holeFillPxVel: readonly [number, number] | null;
} {
  if (atomics === null || atomicExt === null) {
    return { winWord0: null, winWord1: null, winPrevZ: null, holeFillPxVel: null };
  }
  const refMotion = origMotion ?? consMotion ?? [0, 0];
  const bx = Math.floor(((shiftedInputPixel[0] + 0.5) / inW - refMotion[0]) * inW - 0.5);
  const by = Math.floor(((shiftedInputPixel[1] + 0.5) / inH - refMotion[1]) * inH - 0.5);
  const maxX = Math.min(inW, atomicExt[0]);
  const maxY = Math.min(inH, atomicExt[1]);
  let best0 = 0;
  let best1 = 0;
  let bestZ = -1;
  let bestEnc18 = 0;
  for (let i = 0; i < 4; i++) {
    const tx = bx + (i & 1);
    const ty = by + (i >> 1);
    if (tx < 0 || ty < 0 || tx >= maxX || ty >= maxY) continue;
    const s0 =
      (atomics[prevAtomicBufferIndexCpu(tx, ty, 0, atomicExt[0], atomicExt[1])] ?? 0) >>> 0;
    const s1 =
      (atomics[prevAtomicBufferIndexCpu(tx, ty, 1, atomicExt[0], atomicExt[1])] ?? 0) >>> 0;
    const z = isOrtho ? ((s0 >>> 9) & 0x7fffff) / 8388607.0 : unhalf16((s0 >>> 18) & 0x3fff);
    const enc18 = isOrtho ? (((s0 & 0x1ff) << 9) | (s1 & 0x1ff)) >>> 0 : s0 & 0x3ffff;
    const wins = isOrtho ? z > bestZ || (z === bestZ && enc18 > bestEnc18) : s0 >= best0;
    if (wins) {
      best0 = s0;
      best1 = s1;
      bestZ = z;
      bestEnc18 = enc18;
    }
  }
  return {
    winWord0: best0,
    winWord1: best1,
    winPrevZ: best0 !== 0 ? bestZ : 0,
    holeFillPxVel: best0 !== 0 ? decodeHoleFillPolarVelocity(bestEnc18) : [0, 0],
  };
}

export function buildPixelOcclusionReprojectionTrace(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  inW: number,
  inH: number,
  histW: number,
  inPxX: number,
  inPxY: number,
  shiftedInputPixel: readonly [number, number],
  boundaryDilateOffset: readonly [number, number],
  correctedPreviousUv: readonly [number, number],
  upscaleCorrection: number,
  guidePreviousUv: readonly [number, number],
  moirePreviousXY: readonly [number, number] | null,
): TemporalUpscalerPixelOcclusionReprojectionTrace {
  const s232 = grid.stage232;
  const minWords = inW * inH * 4;
  const sBase = (shiftedInputPixel[1] * inW + shiftedInputPixel[0]) * 4;
  const cBase = (inPxY * inW + inPxX) * 4;

  const origEncVec = readFieldWordAt(s232?.dilateReprojectionFieldWords ?? null, minWords, sBase);
  const origMotion = origEncVec !== null ? decodeEncodedVelocityWord(origEncVec) : null;
  const consumedWords = s232?.consumedReprojectionFieldWords ?? null;
  const consEncVec = readFieldWordAt(consumedWords, minWords, sBase);
  const consMotion = consEncVec !== null ? decodeEncodedVelocityWord(consEncVec) : null;
  const consEncJac = readFieldWordAt(consumedWords, minWords, sBase + 1);
  const consStatusWord = readFieldWordAt(consumedWords, minWords, sBase + 2);
  const centerBoundaryWord = readFieldWordAt(consumedWords, minWords, cBase + 2);

  const flagOrNull = (bit: number): boolean | null =>
    consStatusWord !== null ? (consStatusWord & bit) !== 0 : null;
  const encBound =
    centerBoundaryWord !== null
      ? (centerBoundaryWord & TEMPORAL_UPSCALER_DIAG_RF_BOUNDARY_MASK) >>> 0
      : null;
  const decBound = encBound !== null ? decodeEncodedBoundaryWord(encBound) : null;
  const atomicSample = selectWinningPrevAtomicSample(
    s232?.prevAtomicsWords ?? null,
    s232?.atomicInputExtent ?? null,
    inW,
    inH,
    shiftedInputPixel,
    origMotion,
    consMotion,
    (grid.params.depthModel?.[2] ?? 0) > 0,
  );

  return {
    atomicPathActive: s232?.atomicPathActive === true,
    atomicInputExtent: s232?.atomicInputExtent ?? null,
    prevAtomicsByteLength: s232?.prevAtomicsByteLength ?? null,
    winningAtomicWordSlice0: atomicSample.winWord0,
    winningAtomicWordSlice1: atomicSample.winWord1,
    winningPrevClosestDeviceZ: atomicSample.winPrevZ,
    decodedHoleFillPixelVelocity: atomicSample.holeFillPxVel,
    originalDilatedVectorEncoded: origEncVec !== null ? origEncVec >>> 0 : null,
    originalDilatedMotionUv: origMotion,
    consumedVectorEncoded: consEncVec !== null ? consEncVec >>> 0 : null,
    consumedBaseMotionUv: consMotion,
    holeFillActive: flagOrNull(TEMPORAL_UPSCALER_DIAG_RF_FLAG_HOLE_FILLED),
    parallaxDisoccluded: flagOrNull(TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED),
    resurrectedFieldOverridden: flagOrNull(TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED),
    trustedJacobian: flagOrNull(TEMPORAL_UPSCALER_DIAG_RF_FLAG_TRUSTED_JACOBIAN),
    consumedEncodedJacobian: consEncJac !== null ? consEncJac >>> 0 : null,
    decodedJacobian2x2: consEncJac !== null ? decodeEncodedJacobianWord(consEncJac) : null,
    consumedEncodedBoundary: encBound,
    decodedBoundaryOffset: decBound ? decBound.offset : null,
    decodedBoundaryVector: decBound ? decBound.boundary : null,
    appliedBoundaryDilateOffset: boundaryDilateOffset,
    shiftedInputPixel,
    correctedPreviousUv,
    kernelUpscaleCorrection: upscaleCorrection,
    effectiveInputToHistoryFactor: (histW / Math.max(1, inW)) * upscaleCorrection,
    guidePreviousUv,
    moirePreviousXY,
    coverageInputPixel: grid.params.hasCoverage ? [inPxX, inPxY] : null,
  };
}
