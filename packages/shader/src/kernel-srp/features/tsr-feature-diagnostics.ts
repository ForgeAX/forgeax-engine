import { deriveGroup0LayoutFromWgsl } from '../../kernel/index.js';
import { TSR_DIAGNOSTIC_CAPTURE_WGSL } from '../../tsr-source.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelOwnedAssetApi,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../kernel-primitives.js';
import { resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const DIAG_TEX_USAGE = 0x01 | 0x04 | 0x08; // COPY_SRC | TEXTURE_BINDING | STORAGE_BINDING
const DIAG_BUF_USAGE = 0x08 | 0x40; // COPY_DST | UNIFORM

export interface TsrDiagnosticRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TsrDiagnosticCaptureConfig {
  readonly region: TsrDiagnosticRegion;
  readonly maxFrames: number;
  readonly maxBytes: number;
  readonly baseTicketId?: number | undefined;
  /** When true, strips temporal history (`historyValid = 0`) to verify missing-history attribution without fabrication. */
  readonly stripHistory?: boolean | undefined;
}

export interface TsrDiagnosticFrameTicket {
  readonly ticketId: number;
  readonly captureIndex: number;
  readonly tsrFrameIndex: number;
  readonly region: TsrDiagnosticRegion;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly physicalAtlasWidth?: number;
  readonly physicalAtlasHeight?: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly historyWidth: number;
  readonly historyHeight: number;
  readonly historyValid: boolean;
  readonly stripHistory: boolean;
  readonly byteLength: number;
}

export interface TsrDiagnosticCaptureStatus {
  readonly armed: boolean;
  readonly activePassInstalled: boolean;
  readonly stripHistory: boolean;
  readonly capturedFrames: number;
  readonly effectiveMaxFrames: number;
  readonly maxBytes: number;
  readonly allocatedBytes: number;
  readonly recycledBytes: number;
  readonly tickets: readonly TsrDiagnosticFrameTicket[];
}

export type TsrDiagnosticFieldStatus = 'measured' | 'derived' | 'missing';

export interface TsrDiagnosticFieldSource {
  readonly passLabel: string;
  readonly textureLabel: string;
  readonly binding: number;
  readonly channels: string;
}

export interface TsrDiagnosticAttributedValue<T> {
  readonly status: TsrDiagnosticFieldStatus;
  readonly value: T | null;
  readonly source: TsrDiagnosticFieldSource | null;
  readonly note?: string | undefined;
}

export interface DecodedTsrDiagnosticPixel {
  readonly outputXY: readonly [number, number];
  readonly historyValid: boolean;
  readonly historySampleValid: boolean;
  readonly disoccluded: boolean;
  readonly resurrected: boolean;
  readonly motionPixels: readonly [number, number];
  readonly previousPixel: readonly [number, number];
  readonly prevValidity: number;
  readonly newValidity: number;
  readonly rejectionLfr: number;
  readonly reactive: number;
  readonly disableClamp: number;
  readonly currentFilteredColor: TsrDiagnosticAttributedValue<readonly [number, number, number]>;
  readonly rawHistoryColor: TsrDiagnosticAttributedValue<readonly [number, number, number]>;
  readonly clampedHistoryColor: TsrDiagnosticAttributedValue<readonly [number, number, number]>;
  readonly currentBlendWeight: TsrDiagnosticAttributedValue<number>;
  readonly historyBlendWeight: TsrDiagnosticAttributedValue<number>;
  readonly finalOutputColor: TsrDiagnosticAttributedValue<readonly [number, number, number]>;
}

export interface DecodedTsrDiagnosticAtlas {
  readonly ticket: TsrDiagnosticFrameTicket;
  readonly pixels: readonly DecodedTsrDiagnosticPixel[];
  at(outputX: number, outputY: number): DecodedTsrDiagnosticPixel | undefined;
}

export interface TsrHistoryBudgetInput {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly renderScale: number;
  readonly historyScale: 1 | 2;
  readonly useCompute: boolean;
  readonly hdrFormat: GPUTextureFormat;
  readonly leanTemporal: boolean;
  readonly hasTranslucentResponse: boolean;
  readonly resurrection: boolean;
  readonly diagnosticAllocatedBytes: number;
}

export interface TsrHistoryBudgetInspection {
  readonly historyScale: 1 | 2;
  readonly renderScale: number;
  readonly inputExtent: { readonly width: number; readonly height: number };
  readonly outputExtent: { readonly width: number; readonly height: number };
  readonly historyExtent: { readonly width: number; readonly height: number };
  readonly historyPixelMultiplier: 1 | 4;
  readonly colorHistoryBytes: number;
  readonly stabilityHistoryBytes: number;
  readonly dilatedHistoryBytes: number;
  readonly guideHistoryBytes: number;
  readonly moireHistoryBytes: number;
  readonly translucentResponseHistoryBytes: number;
  readonly resurrectionColorBytes: number;
  readonly resurrectionGuideBytes: number;
  readonly totalPersistentBytes: number;
  readonly transientGraphBytes: number;
  readonly cpuSequentialResizePeakBytes: number;
  readonly gpuInFlightResizeCoexistencePeakBytes: number;
  readonly diagnosticAllocatedBytes: number;
}

export function computeTsrHistoryBudget(
  input: TsrHistoryBudgetInput,
  previousPersistentBytes = 0,
): TsrHistoryBudgetInspection {
  const outW = Math.max(1, input.outputWidth | 0);
  const outH = Math.max(1, input.outputHeight | 0);
  const scale = Math.max(0.5, Math.min(1.0, input.renderScale));
  const inExt = resolveRenderScaledExtent(outW, outH, scale);
  const histW = outW * input.historyScale;
  const histH = outH * input.historyScale;
  const inPx = inExt.width * inExt.height;
  const outPx = outW * outH;
  const histPx = histW * histH;
  const hdrBpp = input.hdrFormat === 'rg11b10ufloat' ? 4 : 8;

  const colorHistoryBytes = 2 * histPx * hdrBpp;
  const stabilityHistoryBytes = 2 * histPx * 4;
  const dilatedHistoryBytes = 2 * (input.leanTemporal ? outPx : histPx) * 8;
  const guideHistoryBytes = 2 * outPx * 8;
  const moireHistoryBytes = 2 * outPx * 8;
  const translucentResponseHistoryBytes = input.hasTranslucentResponse ? 2 * outPx * 4 : 0;
  const resurrectionColorBytes = input.resurrection ? 2 * histPx * 8 : 0;
  const resurrectionGuideBytes = input.resurrection ? 2 * inPx * 8 : 0;

  const totalPersistentBytes =
    colorHistoryBytes +
    stabilityHistoryBytes +
    dilatedHistoryBytes +
    guideHistoryBytes +
    moireHistoryBytes +
    translucentResponseHistoryBytes +
    resurrectionColorBytes +
    resurrectionGuideBytes;

  // 16 FP16 + 4 RGBA8 transient graph targets + opaque guide + optional 1x resolved color when historyScale === 2
  const transientInputDomainBytes = inPx * (16 * 8 + 5 * 4 + (input.leanTemporal ? 0 : 8));
  const transientResolveBytes = input.historyScale === 2 ? outPx * hdrBpp : 0;
  const transientGraphBytes = transientInputDomainBytes + transientResolveBytes;

  const prevBytes = previousPersistentBytes > 0 ? previousPersistentBytes : totalPersistentBytes;
  return {
    historyScale: input.historyScale,
    renderScale: scale,
    inputExtent: inExt,
    outputExtent: { width: outW, height: outH },
    historyExtent: { width: histW, height: histH },
    historyPixelMultiplier: input.historyScale === 2 ? 4 : 1,
    colorHistoryBytes,
    stabilityHistoryBytes,
    dilatedHistoryBytes,
    guideHistoryBytes,
    moireHistoryBytes,
    translucentResponseHistoryBytes,
    resurrectionColorBytes,
    resurrectionGuideBytes,
    totalPersistentBytes,
    transientGraphBytes,
    cpuSequentialResizePeakBytes: Math.max(prevBytes, totalPersistentBytes),
    gpuInFlightResizeCoexistencePeakBytes: prevBytes + totalPersistentBytes,
    diagnosticAllocatedBytes: input.diagnosticAllocatedBytes,
  };
}

function f16ToF32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) {
    return frac === 0 ? 0 : sign * 2 ** -14 * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  }
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

export function decodeTsrDiagnosticAtlas(
  rawBytes: Uint8Array,
  ticket: TsrDiagnosticFrameTicket,
): DecodedTsrDiagnosticAtlas {
  const { region, atlasWidth, atlasHeight } = ticket;
  const physW = ticket.physicalAtlasWidth ?? atlasWidth;
  const physH = ticket.physicalAtlasHeight ?? atlasHeight;
  const rowBytes =
    physH > 0 && rawBytes.byteLength >= physW * 8 * physH
      ? Math.floor(rawBytes.byteLength / physH)
      : physW * 8;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const readVec4 = (tx: number, ty: number): readonly [number, number, number, number] => {
    const off = ty * rowBytes + tx * 8;
    if (off + 8 > rawBytes.byteLength) return [0, 0, 0, 0];
    return [
      f16ToF32(view.getUint16(off + 0, true)),
      f16ToF32(view.getUint16(off + 2, true)),
      f16ToF32(view.getUint16(off + 4, true)),
      f16ToF32(view.getUint16(off + 6, true)),
    ];
  };

  const atlasSource = (col: number, channels: string): TsrDiagnosticFieldSource => ({
    passLabel: 'tsr-diagnostic-capture',
    textureLabel: 'tsr-diagnostic-atlas',
    binding: 16,
    channels: `${channels}@col${col}`,
  });
  const finalSource: TsrDiagnosticFieldSource = {
    passLabel: 'tsr-reconstruct',
    textureLabel: 'kernel.tsr.hist-color-write',
    binding: 14,
    channels: 'rgb',
  };

  const pixels: DecodedTsrDiagnosticPixel[] = [];
  for (let ly = 0; ly < region.height; ly++) {
    for (let lx = 0; lx < region.width; lx++) {
      const baseX = lx * 6;
      const c0 = readVec4(baseX + 0, ly);
      const c1 = readVec4(baseX + 1, ly);
      const c2 = readVec4(baseX + 2, ly);
      const c3 = readVec4(baseX + 3, ly);
      const c4 = readVec4(baseX + 4, ly);
      const c5 = readVec4(baseX + 5, ly);
      const flags = Math.round(c5[3]);
      const historySampleValid = (flags & 1) !== 0;
      const disoccluded = (flags & 2) !== 0;
      const resurrected = (flags & 4) !== 0;
      const historyValid = (flags & 8) !== 0 && !ticket.stripHistory;
      const outX = region.x + lx;
      const outY = region.y + ly;

      const missingReason = !historyValid
        ? 'Temporal history missing or stripped (historyValid=0); attribution limited without zero-filling'
        : 'History tap skipped due to parallax disocclusion or zero history weight';

      pixels.push({
        outputXY: [outX, outY],
        historyValid,
        historySampleValid: historyValid && historySampleValid,
        disoccluded,
        resurrected,
        motionPixels: [c4[0], c4[1]],
        previousPixel: [outX + 0.5 + c4[2], outY + 0.5 + c4[3]],
        prevValidity: c5[0],
        newValidity: c3[3],
        rejectionLfr: c5[1],
        reactive: c5[2],
        disableClamp: c2[3],
        currentFilteredColor: {
          status: 'measured',
          value: [c0[0], c0[1], c0[2]],
          source: atlasSource(0, 'rgb'),
        },
        rawHistoryColor:
          historyValid && historySampleValid
            ? { status: 'measured', value: [c1[0], c1[1], c1[2]], source: atlasSource(1, 'rgb') }
            : { status: 'missing', value: null, source: null, note: missingReason },
        clampedHistoryColor:
          historyValid && historySampleValid
            ? { status: 'measured', value: [c2[0], c2[1], c2[2]], source: atlasSource(2, 'rgb') }
            : { status: 'missing', value: null, source: null, note: missingReason },
        currentBlendWeight: !historyValid
          ? { status: 'missing', value: null, source: null, note: missingReason }
          : historySampleValid
            ? { status: 'measured', value: c0[3], source: atlasSource(0, 'a') }
            : {
                status: 'derived',
                value: 1,
                source: null,
                note: 'Current filtered frame contributes full output because history tap was skipped by disocclusion',
              },
        historyBlendWeight:
          historyValid && historySampleValid
            ? { status: 'measured', value: c1[3], source: atlasSource(1, 'a') }
            : { status: 'missing', value: null, source: null, note: missingReason },
        finalOutputColor: {
          status: 'measured',
          value: [c3[0], c3[1], c3[2]],
          source: finalSource,
        },
      });
    }
  }

  return {
    ticket,
    pixels,
    at(outputX: number, outputY: number) {
      const lx = outputX - region.x;
      const ly = outputY - region.y;
      if (lx < 0 || ly < 0 || lx >= region.width || ly >= region.height) return undefined;
      return pixels[ly * region.width + lx];
    },
  };
}

export class TsrDiagnosticCaptureController {
  private readonly assets: KernelOwnedAssetApi;
  private readonly featureName: string;
  private readonly useCompute: boolean;
  private config: TsrDiagnosticCaptureConfig | undefined;
  private passInstalled = false;
  private effectiveMaxFrames = 0;
  private nextTicketId = 940_000;
  private activeFrameTicket = 0;
  private activeFrameArmed = false;
  private activeDispatchW = 0;
  private activeDispatchH = 0;
  private shaderId: ShaderProgramId | undefined;
  private diagTexId: TextureId | undefined;
  private diagTexW = 0;
  private diagTexH = 0;
  private diagParamsBuf: BufferId | undefined;
  private allocatedBytes = 0;
  private recycledBytes = 0;
  private readonly tickets: TsrDiagnosticFrameTicket[] = [];
  private readonly diagParamsU32 = new Uint32Array(4);

  constructor(assets: KernelOwnedAssetApi, featureName: string, useCompute: boolean) {
    this.assets = assets;
    this.featureName = featureName;
    this.useCompute = useCompute;
  }

  isArmed(): boolean {
    return this.useCompute && this.config !== undefined && this.effectiveMaxFrames > 0;
  }

  shouldStripHistory(): boolean {
    return this.isArmed() && this.config?.stripHistory === true;
  }

  arm(config: TsrDiagnosticCaptureConfig): boolean {
    const wasInstalled = this.passInstalled;
    this.releaseGpuResources();
    this.tickets.length = 0;
    const rx = Math.max(0, config.region.x | 0);
    const ry = Math.max(0, config.region.y | 0);
    const rw = Math.max(1, config.region.width | 0);
    const rh = Math.max(1, config.region.height | 0);
    const frameBytes = rw * 6 * rh * 8;
    const maxBytes = Math.max(frameBytes, config.maxBytes | 0);
    const maxFrames = Math.max(
      0,
      Math.min(config.maxFrames | 0, Math.floor(maxBytes / frameBytes)),
    );
    this.config = {
      region: { x: rx, y: ry, width: rw, height: rh },
      maxFrames: config.maxFrames,
      maxBytes,
      baseTicketId: config.baseTicketId,
      stripHistory: config.stripHistory === true,
    };
    this.effectiveMaxFrames = this.useCompute ? maxFrames : 0;
    this.nextTicketId = config.baseTicketId ?? 940_000;
    this.activeFrameArmed = false;
    return wasInstalled || this.isArmed();
  }

  clear(): boolean {
    const hadInstalled = this.passInstalled || this.config !== undefined;
    this.config = undefined;
    this.effectiveMaxFrames = 0;
    this.activeFrameArmed = false;
    this.tickets.length = 0;
    this.releaseGpuResources();
    return hadInstalled;
  }

  recycleGpuResources(): number {
    this.effectiveMaxFrames = 0;
    this.activeFrameArmed = false;
    return this.releaseGpuResources();
  }

  getAllocatedBytes(): number {
    return this.allocatedBytes;
  }

  getStatus(): TsrDiagnosticCaptureStatus {
    return {
      armed: this.isArmed(),
      activePassInstalled: this.passInstalled,
      stripHistory: this.config?.stripHistory === true,
      capturedFrames: this.tickets.length,
      effectiveMaxFrames: this.effectiveMaxFrames,
      maxBytes: this.config?.maxBytes ?? 0,
      allocatedBytes: this.allocatedBytes,
      recycledBytes: this.recycledBytes,
      tickets: [...this.tickets],
    };
  }

  markGraphRebuilt(): void {
    this.passInstalled = false;
  }

  installPasses(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    inputs: {
      readonly reads: readonly KernelGraphTextureRef[];
      readonly finalColor: KernelGraphTextureHandle;
      readonly linearSampler: SamplerId;
      readonly getParamsBuf: () => BufferId;
      readonly getFrameState: (frame: KernelStandardPipelineFrame) => {
        readonly inW: number;
        readonly inH: number;
        readonly outW: number;
        readonly outH: number;
        readonly histW: number;
        readonly histH: number;
        readonly tsrFrameIndex: number;
        readonly historyValid: boolean;
      };
    },
  ): Result<void, KernelError> {
    if (!this.isArmed()) {
      this.passInstalled = false;
      return ok(undefined);
    }
    const shaderRes = this.ensureShader();
    if (!shaderRes.ok) return shaderRes;

    const diagTexHandleRes = builder.importTexture(
      `${this.featureName}.diagnostic-atlas`,
      { format: 'rgba16float' },
      () => this.ensureAtlasTexture(),
    );
    if (!diagTexHandleRes.ok) return diagTexHandleRes;
    const diagTexHandle = diagTexHandleRes.value;

    const diagBufHandleRes = builder.importBuffer(`${this.featureName}.diagnostic-params`, () =>
      this.ensureParamsBuffer(),
    );
    if (!diagBufHandleRes.ok) return diagBufHandleRes;
    const diagBufHandle = diagBufHandleRes.value;

    let bg: BindingSetId = 0 as BindingSetId;
    const computeRes = builder.addComputePass('tsr-diagnostic-capture', {
      textureReads: [...inputs.reads, inputs.finalColor],
      textureWrites: [diagTexHandle],
      bufferReads: [diagBufHandle],
      when: () => this.canCaptureNextFrame(),
      prepare: (frame, res) => {
        const cfg = this.config;
        if (cfg === undefined || !this.canCaptureNextFrame()) {
          this.activeFrameArmed = false;
          return;
        }
        const st = inputs.getFrameState(frame);
        const rx = Math.min(cfg.region.x, Math.max(0, st.histW - 1));
        const ry = Math.min(cfg.region.y, Math.max(0, st.histH - 1));
        const rw = Math.max(1, Math.min(cfg.region.width, st.histW - rx));
        const rh = Math.max(1, Math.min(cfg.region.height, st.histH - ry));
        this.diagParamsU32[0] = rx >>> 0;
        this.diagParamsU32[1] = ry >>> 0;
        this.diagParamsU32[2] = rw >>> 0;
        this.diagParamsU32[3] = rh >>> 0;
        this.activeDispatchW = rw;
        this.activeDispatchH = rh;
        this.ensureAtlasTexture();
        const pBuf = this.ensureParamsBuffer();
        this.assets.writeBuffer(
          pBuf,
          0,
          new Uint8Array(
            this.diagParamsU32.buffer,
            this.diagParamsU32.byteOffset,
            this.diagParamsU32.byteLength,
          ),
        );
        const b = res.beginBindingSet();
        for (let i = 0; i < inputs.reads.length; i++) {
          const ref = inputs.reads[i];
          if (ref !== undefined) res.bindTexture(b, i, ref);
        }
        b.bindSampler(12, inputs.linearSampler);
        b.bindBuffer(13, inputs.getParamsBuf());
        res.bindTexture(b, 14, inputs.finalColor);
        b.bindBuffer(15, pBuf);
        res.bindTexture(b, 16, diagTexHandle);
        bg = b.finish();

        const ticketId = this.nextTicketId++;
        this.activeFrameTicket = ticketId;
        this.activeFrameArmed = true;
        this.tickets.push({
          ticketId,
          captureIndex: this.tickets.length,
          tsrFrameIndex: st.tsrFrameIndex,
          region: { x: rx, y: ry, width: rw, height: rh },
          atlasWidth: rw * 6,
          atlasHeight: rh,
          physicalAtlasWidth: Math.max(rw * 6, this.diagTexW),
          physicalAtlasHeight: Math.max(rh, this.diagTexH),
          inputWidth: st.inW,
          inputHeight: st.inH,
          outputWidth: st.outW,
          outputHeight: st.outH,
          historyWidth: st.histW,
          historyHeight: st.histH,
          historyValid: st.historyValid,
          stripHistory: cfg.stripHistory === true,
          byteLength: rw * 6 * rh * 8,
        });
      },
      encode: (pass) => {
        const liveShader = this.shaderId;
        if (!this.activeFrameArmed || this.config === undefined || liveShader === undefined) return;
        pass.dispatch(
          liveShader,
          bg,
          0,
          0,
          Math.ceil(Math.max(1, this.activeDispatchW) / 8),
          Math.ceil(Math.max(1, this.activeDispatchH) / 8),
          1,
        );
      },
    });
    if (!computeRes.ok) return computeRes;

    const rbRes = builder.addReadbackPass('tsr-diagnostic-readback', {
      source: diagTexHandle,
      ticketId: () => this.activeFrameTicket,
      when: () => this.activeFrameArmed,
    });
    if (!rbRes.ok) return rbRes;
    this.passInstalled = true;
    return ok(undefined);
  }

  private canCaptureNextFrame(): boolean {
    return this.isArmed() && this.tickets.length < this.effectiveMaxFrames;
  }

  private ensureShader(): Result<ShaderProgramId, KernelError> {
    if (this.shaderId !== undefined) return ok(this.shaderId);
    const res = this.assets.registerShaderProgram({
      code: TSR_DIAGNOSTIC_CAPTURE_WGSL,
      computeEntryPoint: 'tsr_diagnostic_capture',
      layoutFamilyId: 0,
      bindGroupLayouts: [deriveGroup0LayoutFromWgsl(TSR_DIAGNOSTIC_CAPTURE_WGSL)],
      label: `${this.featureName}.diagnosticCapture`,
    });
    if (res.ok) this.shaderId = res.value;
    return res;
  }

  private ensureAtlasTexture(): TextureId {
    const rw = Math.max(1, this.config?.region.width ?? 1);
    const rh = Math.max(1, this.config?.region.height ?? 1);
    const aw = rw * 6;
    const ah = rh;
    if (this.diagTexId !== undefined && this.diagTexW === aw && this.diagTexH === ah) {
      return this.diagTexId;
    }
    if (this.diagTexId !== undefined) {
      const oldBytes = this.diagTexW * this.diagTexH * 8;
      this.assets.destroyTexture(this.diagTexId);
      this.allocatedBytes = Math.max(0, this.allocatedBytes - oldBytes);
      this.recycledBytes += oldBytes;
      this.diagTexId = undefined;
    }
    const bytes = aw * ah * 8;
    const res = this.assets.createTexture(
      {
        width: aw,
        height: ah,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: DIAG_TEX_USAGE,
        label: `${this.featureName}.diagnostic-atlas`,
      },
      new Uint8Array(bytes),
    );
    if (res.ok) {
      this.diagTexId = res.value;
      this.diagTexW = aw;
      this.diagTexH = ah;
      this.allocatedBytes += bytes;
    }
    return this.diagTexId ?? (0 as TextureId);
  }

  private ensureParamsBuffer(): BufferId {
    if (this.diagParamsBuf !== undefined) return this.diagParamsBuf;
    const res = this.assets.createBuffer(
      {
        size: 16,
        usage: DIAG_BUF_USAGE,
        label: `${this.featureName}.diagnostic-params`,
      },
      new Uint8Array(16),
    );
    if (res.ok) {
      this.diagParamsBuf = res.value;
      this.allocatedBytes += 16;
    }
    return this.diagParamsBuf ?? (0 as BufferId);
  }

  private releaseGpuResources(): number {
    let freed = 0;
    if (this.diagTexId !== undefined) {
      const b = this.diagTexW * this.diagTexH * 8;
      this.assets.destroyTexture(this.diagTexId);
      this.diagTexId = undefined;
      this.diagTexW = 0;
      this.diagTexH = 0;
      freed += b;
    }
    if (this.diagParamsBuf !== undefined) {
      this.assets.destroyBuffer(this.diagParamsBuf);
      this.diagParamsBuf = undefined;
      freed += 16;
    }
    if (this.shaderId !== undefined) {
      this.assets.destroyShaderProgram(this.shaderId);
      this.shaderId = undefined;
    }
    this.allocatedBytes = 0;
    this.recycledBytes += freed;
    this.passInstalled = false;
    return freed;
  }
}
