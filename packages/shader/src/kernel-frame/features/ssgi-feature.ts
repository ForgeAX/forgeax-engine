// Native Screen-Space Global Illumination (SSGI — SSILVB 32-bit Visibility Bitmask AO +
// 1-bounce Diffuse GI) KernelRenderFeature on KernelRenderGraph:
//   - Pass 1 (Trace): Single MRT pass writing AO (`rgba8unorm`) & GI (`rgba16float`)
//     * Automatic Standard-Z & Reverse-Z depth handling
//     * Optional HZB depth-pyramid mip-selected marching (consumes `targets.extras.hzb`)
//     * Full support for non-MSAA and 4x MSAA scene depth
//   - Pass 2 (Optional Temporal): Motion-vector / camera-reprojection MRT filter via `TemporalHistoryPool`
//   - Pass 3 (Feature Apply): Multi-bounce AO + diffuse GI composite into HDR scene color
// Single authority consumed by both `KernelStandardSceneRenderer` (replacing standalone GTAO
// when active) and Three.js Direct `SSGINode` post-processing bridges.

import {
  type BuildSsgiTraceWgslOptions,
  buildSsgiApplyWgsl,
  buildSsgiTemporalWgsl,
  buildSsgiTraceWgsl,
} from '../../kernel/features-wgsl/ssgi.js';
import { readKernelDepthPyramidPlan } from '../depth-pyramid.js';
import { type GtaoNormalEncoding, gtaoNormalEncodingCode } from '../feature-keys.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, SamplerId, ShaderProgramId } from '../kernel-primitives.js';
import { err, type KernelError, ok, type Result } from '../kernel-primitives.js';
import { kernelMat4Invert, packViewUnprojectParams } from '../math.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export {
  type BuildSsgiTraceWgslOptions,
  buildSsgiApplyWgsl,
  buildSsgiTemporalWgsl,
  buildSsgiTraceWgsl,
};

export const FEATURE_SSGI = 'kernel.ssgi';
export const SSGI_AO_EXTRA_KEY = 'ssgiAo';
export const SSGI_GI_EXTRA_KEY = 'ssgiGi';
export const SSGI_TRACE_UNIFORM_FLOATS = 48;
export const SSGI_TEMPORAL_UNIFORM_FLOATS = 40;

const DEG2RAD = Math.PI / 180;
const TEMPORAL_ROTATIONS = [60, 300, 180, 240, 120, 0] as const;
const SPATIAL_OFFSETS = [0, 0.5, 0.25, 0.75] as const;
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export type SsgiHzbMode = 'off' | 'linear-view' | 'device-depth';

export interface SsgiPassConfig {
  readonly sliceCount?: number | undefined;
  readonly stepCount?: number | undefined;
  readonly radius?: number | undefined;
  readonly expFactor?: number | undefined;
  readonly thickness?: number | undefined;
  readonly backfaceLighting?: number | undefined;
  readonly aoIntensity?: number | undefined;
  readonly giIntensity?: number | undefined;
  readonly useScreenSpaceSampling?: boolean | undefined;
  readonly useLinearThickness?: boolean | undefined;
  readonly useTemporalFiltering?: boolean | undefined;
  readonly temporalBlend?: number | undefined;
  readonly varianceGamma?: number | undefined;
  readonly scale?: number | undefined;
  readonly normalEncoding?: GtaoNormalEncoding | undefined;
  readonly hzbMode?: SsgiHzbMode | undefined;
  readonly hzbMaxMip?: number | undefined;
  readonly hzbMipBias?: number | undefined;
  readonly maxLumaClamp?: number | undefined;
  readonly cameraFovDeg?: number | undefined;
  readonly cameraFar?: number | undefined;
}

export interface SsgiTraceUniformInput {
  readonly proj?: Float32Array | undefined;
  readonly view?: Float32Array | undefined;
  readonly width: number;
  readonly height: number;
  readonly config?: SsgiPassConfig | undefined;
  readonly normalEncodingOverride?: GtaoNormalEncoding | undefined;
  readonly useGBufferNormal: boolean;
  readonly useHzb: boolean;
  readonly frameIndex?: number | undefined;
  readonly temporalDirection?: number | undefined;
  readonly temporalOffset?: number | undefined;
}

export interface SsgiGpuResources {
  readonly sampler: SamplerId;
  readonly traceSingleShader: ShaderProgramId;
  readonly traceMsaaShader: ShaderProgramId;
  readonly traceSingleHzbShader: ShaderProgramId;
  readonly traceMsaaHzbShader: ShaderProgramId;
  readonly temporalSingleShader: ShaderProgramId;
  readonly temporalMsaaShader: ShaderProgramId;
  readonly applyShader: ShaderProgramId;
  readonly aoFormat: GPUTextureFormat;
  readonly giFormat: GPUTextureFormat;
  readonly hdrFormat: GPUTextureFormat;
  dispose(): void;
}

export interface InstallSsgiPassesOptions<TFrame> {
  readonly prefix: string;
  readonly beauty: KernelGraphTextureHandle;
  readonly depthView: KernelGraphTextureRef;
  readonly normalTexture?: KernelGraphTextureHandle | undefined;
  readonly hzbTexture?: KernelGraphTextureHandle | undefined;
  readonly velocityTexture?: KernelGraphTextureHandle | undefined;
  readonly fallbackTexture: KernelGraphTextureHandle;
  readonly destinationAo: KernelGraphTextureHandle;
  readonly destinationGi: KernelGraphTextureHandle;
  readonly resources: SsgiGpuResources;
  readonly config?: SsgiPassConfig | undefined;
  readonly getConfig?: ((frame: TFrame) => SsgiPassConfig | undefined) | undefined;
  readonly getProjection: (frame: TFrame) => Float32Array | undefined;
  readonly getView: (frame: TFrame) => Float32Array | undefined;
  readonly getViewProj?: ((frame: TFrame) => Float32Array | undefined) | undefined;
  readonly getScreenSize: (frame: TFrame) => readonly [number, number];
  readonly getNormalEncoding?: ((frame: TFrame) => GtaoNormalEncoding | undefined) | undefined;
  readonly isMsaaDepth?: ((frame: TFrame) => boolean) | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly historyKey?: string | undefined;
}

export interface SsgiKernelFeatureOptions extends SsgiPassConfig {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly aoFormat?: GPUTextureFormat | undefined;
  readonly giFormat?: GPUTextureFormat | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Scene HDR composite AO strength (default `1.0`). */
  readonly aoStrength?: number | undefined;
  /** Scene HDR composite GI strength (default `1.0`). */
  readonly giStrength?: number | undefined;
  /** Enable.x / Jimenez 2016 MultiBounceAO colored crevice lift (default `true`). */
  readonly multiBounce?: boolean | undefined;
  /**
   * When `'outputs-only'`, publishes `targets.extras.ssgiAo` & `targets.extras.ssgiGi` without
   * mutating `targets.currentColor`. Default `'ao-and-gi'`.
   */
  readonly applyMode?: 'ao-and-gi' | 'outputs-only' | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SsgiKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
}

/** Detects whether a column-major WebGPU [0, 1] projection matrix uses Reverse-Z (near=1, far=0). */
export function isReverseZProjection(proj: Float32Array | undefined): boolean {
  if (proj === undefined || proj.length < 16) return false;
  const p22 = proj[10] ?? 0;
  const p32 = proj[14] ?? 0;
  const p33 = proj[15] ?? 0;
  if (Math.abs(p33) > 0.5) return p22 > 0;
  return p22 >= 0 && p32 > 0;
}

function deriveHalfProjScale(
  proj: Float32Array | undefined,
  height: number,
  fovOverrideDeg: number | undefined,
): number {
  if (fovOverrideDeg !== undefined && Number.isFinite(fovOverrideDeg) && fovOverrideDeg > 1) {
    return (height / (Math.tan(fovOverrideDeg * DEG2RAD * 0.5) * 2)) * 0.5;
  }
  const p11 = proj !== undefined && proj.length >= 16 ? Math.abs(proj[5] ?? 0) : 0;
  if (p11 > 1e-4) return height * p11 * 0.25;
  return (height / (Math.tan(60 * DEG2RAD * 0.5) * 2)) * 0.5;
}

function deriveCameraFar(
  proj: Float32Array | undefined,
  farOverride: number | undefined,
  reverseZ: boolean,
): number {
  if (farOverride !== undefined && Number.isFinite(farOverride) && farOverride > 1e-3) {
    return farOverride;
  }
  if (proj === undefined || proj.length < 16) return 500;
  const p22 = proj[10] ?? 0;
  const p32 = proj[14] ?? 0;
  const isOrtho = Math.abs(proj[15] ?? 0) > 0.5;
  if (isOrtho) {
    if (Math.abs(p22) <= 1e-8) return 500;
    const range = 1 / Math.abs(p22);
    return Math.max(1e-3, reverseZ ? p32 * range : (1 - p32) * range);
  }
  if (reverseZ) {
    return p22 > 1e-8 && p32 > 1e-8 ? Math.max(1e-3, p32 / p22) : 500;
  }
  const denom = p22 + 1;
  return Math.abs(denom) > 1e-8 && p32 < -1e-8 ? Math.max(1e-3, p32 / denom) : 500;
}

function resolveHzbModeCode(
  useHzb: boolean,
  hzbMode: SsgiHzbMode | undefined,
  reverseZ: boolean,
): number {
  if (!useHzb || hzbMode === 'off') return 0;
  if (hzbMode === 'device-depth') return 2;
  if (hzbMode === 'linear-view') return 1;
  return reverseZ ? 1 : 0;
}

function resolveHzbMaxMip(width: number, height: number, override: number | undefined): number {
  if (override !== undefined && Number.isFinite(override) && override >= 0) {
    return Math.floor(override);
  }
  const halfMax = Math.max(1, Math.floor(Math.max(width, height) * 0.5));
  return Math.min(8, Math.max(0, Math.floor(Math.log2(halfMax))));
}

function packSsgiTemporalAndFlags(
  input: SsgiTraceUniformInput,
  cfg: SsgiPassConfig | undefined,
  w: number,
  h: number,
  reverseZ: boolean,
  out: Float32Array,
  offset: number,
): void {
  const useTemporal = cfg?.useTemporalFiltering === true;
  if (input.temporalDirection !== undefined && input.temporalOffset !== undefined) {
    out[offset + 20] = input.temporalDirection;
    out[offset + 21] = input.temporalOffset;
  } else if (useTemporal) {
    const fid = input.frameIndex ?? 0;
    out[offset + 20] = (TEMPORAL_ROTATIONS[fid % TEMPORAL_ROTATIONS.length] ?? 0) / 360;
    out[offset + 21] = SPATIAL_OFFSETS[fid % SPATIAL_OFFSETS.length] ?? 0;
  } else {
    out[offset + 20] = 1;
    out[offset + 21] = 1;
  }
  out[offset + 22] = cfg?.useScreenSpaceSampling === false ? 0 : 1;
  out[offset + 23] = cfg?.useLinearThickness === true ? 1 : 0;

  out[offset + 24] = input.useGBufferNormal ? 1 : 0;
  out[offset + 25] = gtaoNormalEncodingCode(cfg?.normalEncoding ?? input.normalEncodingOverride);
  out[offset + 26] = reverseZ ? 1 : 0;
  out[offset + 27] = input.useHzb ? resolveHzbMaxMip(w, h, cfg?.hzbMaxMip) : 0;

  out[offset + 28] = resolveHzbModeCode(input.useHzb, cfg?.hzbMode, reverseZ);
  out[offset + 29] = cfg?.hzbMipBias ?? 0;
  out[offset + 30] = cfg?.maxLumaClamp ?? 7.0;
  out[offset + 31] = 0;
}

/**
 * Packs the 48-float (`192 B`) SSGI trace uniform block into `out[offset..offset+47]`
 * with zero heap allocations.
 */
export function packSsgiTraceUniforms(
  input: SsgiTraceUniformInput,
  out: Float32Array,
  offset = 0,
): Float32Array {
  const cfg = input.config;
  const reverseZ = isReverseZProjection(input.proj);
  packViewUnprojectParams(input.proj, out, offset);

  const w = Math.max(1, input.width);
  const h = Math.max(1, input.height);
  out[offset + 8] = w;
  out[offset + 9] = h;
  out[offset + 10] = deriveHalfProjScale(input.proj, h, cfg?.cameraFovDeg);
  out[offset + 11] = deriveCameraFar(input.proj, cfg?.cameraFar, reverseZ);

  out[offset + 12] = cfg?.radius ?? 12;
  out[offset + 13] = cfg?.expFactor ?? 1;
  out[offset + 14] = cfg?.thickness ?? 1;
  out[offset + 15] = cfg?.backfaceLighting ?? 0;

  out[offset + 16] = cfg?.sliceCount ?? 1;
  out[offset + 17] = cfg?.stepCount ?? 12;
  out[offset + 18] = cfg?.aoIntensity ?? 1;
  out[offset + 19] = cfg?.giIntensity ?? 10;

  packSsgiTemporalAndFlags(input, cfg, w, h, reverseZ, out, offset);

  const view = input.view;
  out.set(
    view !== undefined && view.length >= 16 ? view.subarray(0, 16) : IDENTITY_MAT4,
    offset + 32,
  );
  return out;
}

function destroyShaders(assets: KernelAssetApi, ids: readonly ShaderProgramId[]): void {
  for (const id of ids) {
    if (id !== 0) assets.destroyShaderProgram(id);
  }
}

/** Creates reusable SSGI GPU shaders and sampler owned by a renderer or post-process controller. */
export function createSsgiGpuResources(
  assets: KernelAssetApi,
  aoFormat: GPUTextureFormat = 'rgba8unorm',
  giFormat: GPUTextureFormat = 'rgba16float',
  hdrFormat: GPUTextureFormat = 'rgba16float',
): Result<SsgiGpuResources, KernelError> {
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'kernel.ssgi.sampler',
  });
  if (!samplerRes.ok) return samplerRes;

  const created: ShaderProgramId[] = [];
  const registerMrt = (code: string, label: string): Result<ShaderProgramId, KernelError> => {
    const res = assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [aoFormat, giFormat],
      label,
    });
    if (res.ok) created.push(res.value);
    return res;
  };

  const fail = (error: KernelError): Result<SsgiGpuResources, KernelError> => {
    destroyShaders(assets, created);
    assets.destroySampler(samplerRes.value);
    return err(error);
  };

  const tSingle = registerMrt(
    buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: false }),
    'kernel.ssgi.trace.single',
  );
  if (!tSingle.ok) return fail(tSingle.error);
  const tMsaa = registerMrt(
    buildSsgiTraceWgsl({ msaaDepth: true, hasHzb: false }),
    'kernel.ssgi.trace.msaa',
  );
  if (!tMsaa.ok) return fail(tMsaa.error);
  const tSingleHzb = registerMrt(
    buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: true }),
    'kernel.ssgi.trace.single.hzb',
  );
  if (!tSingleHzb.ok) return fail(tSingleHzb.error);
  const tMsaaHzb = registerMrt(
    buildSsgiTraceWgsl({ msaaDepth: true, hasHzb: true }),
    'kernel.ssgi.trace.msaa.hzb',
  );
  if (!tMsaaHzb.ok) return fail(tMsaaHzb.error);
  const tmpSingle = registerMrt(buildSsgiTemporalWgsl(false), 'kernel.ssgi.temporal.single');
  if (!tmpSingle.ok) return fail(tmpSingle.error);
  const tmpMsaa = registerMrt(buildSsgiTemporalWgsl(true), 'kernel.ssgi.temporal.msaa');
  if (!tmpMsaa.ok) return fail(tmpMsaa.error);

  const applyRes = assets.registerShaderProgram({
    code: buildSsgiApplyWgsl(),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'kernel.ssgi.apply',
  });
  if (!applyRes.ok) return fail(applyRes.error);
  created.push(applyRes.value);

  const sampler = samplerRes.value;
  let disposed = false;
  return ok({
    sampler,
    traceSingleShader: tSingle.value,
    traceMsaaShader: tMsaa.value,
    traceSingleHzbShader: tSingleHzb.value,
    traceMsaaHzbShader: tMsaaHzb.value,
    temporalSingleShader: tmpSingle.value,
    temporalMsaaShader: tmpMsaa.value,
    applyShader: applyRes.value,
    aoFormat,
    giFormat,
    hdrFormat,
    dispose() {
      if (disposed) return;
      disposed = true;
      destroyShaders(assets, created);
      assets.destroySampler(sampler);
    },
  });
}

function appendUniqueRef(list: KernelGraphTextureRef[], ref: KernelGraphTextureRef): void {
  if (!list.includes(ref)) list.push(ref);
}

function installSsgiTemporalPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallSsgiPassesOptions<TFrame>,
  rawAo: KernelGraphTextureHandle,
  rawGi: KernelGraphTextureHandle,
  scale: number,
): Result<void, KernelError> {
  const {
    prefix,
    depthView,
    velocityTexture,
    destinationAo,
    destinationGi,
    resources,
    historyPool,
  } = options;
  if (historyPool === undefined) return ok(undefined);

  const hKeyBase = options.historyKey ?? `${prefix}.history`;
  let aoSlot: TemporalHistorySlot | undefined;
  let giSlot: TemporalHistorySlot | undefined;
  const acquireSlots = (frame: TFrame): void => {
    const [w, h] = options.getScreenSize(frame);
    const sw = Math.max(1, Math.round(w * scale));
    const sh = Math.max(1, Math.round(h * scale));
    const aoRes = historyPool.acquire(`${hKeyBase}.ao`, {
      width: sw,
      height: sh,
      format: resources.aoFormat,
    });
    const giRes = historyPool.acquire(`${hKeyBase}.gi`, {
      width: sw,
      height: sh,
      format: resources.giFormat,
    });
    aoSlot = aoRes.ok ? aoRes.value : undefined;
    giSlot = giRes.ok ? giRes.value : undefined;
  };

  const aoReadRes = builder.importTexture(
    `${prefix}.hist-ao-read`,
    { format: resources.aoFormat },
    (f) => {
      acquireSlots(f);
      return aoSlot?.read ?? (0 as never);
    },
  );
  if (!aoReadRes.ok) return aoReadRes;
  const aoWriteRes = builder.importTexture(
    `${prefix}.hist-ao-write`,
    { format: resources.aoFormat },
    () => aoSlot?.write ?? (0 as never),
  );
  if (!aoWriteRes.ok) return aoWriteRes;
  const giReadRes = builder.importTexture(
    `${prefix}.hist-gi-read`,
    { format: resources.giFormat },
    () => giSlot?.read ?? (0 as never),
  );
  if (!giReadRes.ok) return giReadRes;
  const giWriteRes = builder.importTexture(
    `${prefix}.hist-gi-write`,
    { format: resources.giFormat },
    () => giSlot?.write ?? (0 as never),
  );
  if (!giWriteRes.ok) return giWriteRes;

  const uboF32 = new Float32Array(SSGI_TEMPORAL_UNIFORM_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const prevVp = new Float32Array(16);
  let hasPrevVp = false;
  let bgId = 0 as BindingSetId;

  const reads: KernelGraphTextureRef[] = [
    rawAo,
    rawGi,
    aoReadRes.value,
    giReadRes.value,
    depthView,
  ];
  if (velocityTexture !== undefined) appendUniqueRef(reads, velocityTexture);

  const passRes = builder.addRasterPass(`${prefix}.temporal`, {
    reads,
    colorAttachments: [
      { target: aoWriteRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      { target: giWriteRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare: (frame, res) => {
      const cfg = options.getConfig?.(frame) ?? options.config;
      const [w, h] = options.getScreenSize(frame);
      const sw = Math.max(1, Math.round(w * scale));
      const sh = Math.max(1, Math.round(h * scale));
      const vp = options.getViewProj?.(frame);
      if (vp !== undefined && vp.length >= 16) {
        kernelMat4Invert(vp, invVpScratch);
      } else {
        invVpScratch.set(IDENTITY_MAT4);
      }
      uboF32.set(invVpScratch, 0);
      uboF32.set(hasPrevVp ? prevVp : IDENTITY_MAT4, 16);
      const validHist =
        aoSlot?.historyValid === true &&
        giSlot?.historyValid === true &&
        (velocityTexture !== undefined || hasPrevVp);
      const useTemp = cfg?.useTemporalFiltering === true && validHist;
      uboF32[32] = useTemp ? (cfg?.temporalBlend ?? 0.85) : 0;
      uboF32[33] = velocityTexture !== undefined ? 1 : 0;
      uboF32[34] = isReverseZProjection(options.getProjection(frame)) ? 1 : 0;
      uboF32[35] = cfg?.varianceGamma ?? 1.25;
      uboF32[36] = sw;
      uboF32[37] = sh;
      uboF32[38] = 1 / sw;
      uboF32[39] = 1 / sh;
      if (vp !== undefined && vp.length >= 16) {
        prevVp.set(vp.subarray(0, 16));
        hasPrevVp = true;
      }

      const slice = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      b.bindSampler(1, resources.sampler);
      res.bindTexture(b, 2, rawAo);
      res.bindTexture(b, 3, rawGi);
      res.bindTexture(b, 4, aoReadRes.value);
      res.bindTexture(b, 5, giReadRes.value);
      res.bindTexture(b, 6, depthView);
      res.bindTexture(b, 7, velocityTexture ?? rawAo);
      bgId = b.finish();
    },
    encode: (pass, frame) => {
      if (bgId === 0) return;
      const shader =
        options.isMsaaDepth?.(frame) === true
          ? resources.temporalMsaaShader
          : resources.temporalSingleShader;
      pass.drawFullscreen(shader, bgId);
    },
  });
  if (!passRes.ok) return passRes;

  const copyAo = builder.addCopyTexturePass(`${prefix}.hist-ao-out`, {
    source: aoWriteRes.value,
    destination: destinationAo,
  });
  if (!copyAo.ok) return copyAo;
  return builder.addCopyTexturePass(`${prefix}.hist-gi-out`, {
    source: giWriteRes.value,
    destination: destinationGi,
  });
}

/**
 * Installs the single-authority SSILVB SSGI passes into any `KernelRenderGraphBuilderLike`,
 * writing `location(0)` AO into `destinationAo` and `location(1)` 1-bounce GI into `destinationGi`.
 */
export function installSsgiPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallSsgiPassesOptions<TFrame>,
): Result<void, KernelError> {
  const { prefix, beauty, depthView, normalTexture, hzbTexture, fallbackTexture, resources } =
    options;
  const staticScale = options.config?.scale ?? 1;
  const hasTemporalPass =
    options.historyPool !== undefined && options.config?.useTemporalFiltering === true;

  let traceAoTarget = options.destinationAo;
  let traceGiTarget = options.destinationGi;
  if (hasTemporalPass) {
    const scaleOpt = staticScale !== 1 ? { scale: staticScale } : {};
    const rawAoRes = builder.createTexture(`${prefix}.raw-ao`, {
      format: resources.aoFormat,
      ...scaleOpt,
    });
    if (!rawAoRes.ok) return rawAoRes;
    const rawGiRes = builder.createTexture(`${prefix}.raw-gi`, {
      format: resources.giFormat,
      ...scaleOpt,
    });
    if (!rawGiRes.ok) return rawGiRes;
    traceAoTarget = rawAoRes.value;
    traceGiTarget = rawGiRes.value;
  }

  const useHzbBinding = hzbTexture !== undefined && options.config?.hzbMode !== 'off';
  const reads: KernelGraphTextureRef[] = [beauty, depthView];
  appendUniqueRef(reads, normalTexture ?? fallbackTexture);
  if (useHzbBinding && hzbTexture !== undefined) appendUniqueRef(reads, hzbTexture);

  const uboF32 = new Float32Array(SSGI_TRACE_UNIFORM_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  let bgId = 0 as BindingSetId;
  let frameCounter = 0;

  const traceRes = builder.addRasterPass(`${prefix}.trace`, {
    reads,
    colorAttachments: [
      { target: traceAoTarget, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      { target: traceGiTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare: (frame, res) => {
      const cfg = options.getConfig?.(frame) ?? options.config;
      const scale = cfg?.scale ?? staticScale;
      const [w, h] = options.getScreenSize(frame);
      const fid = cfg?.useTemporalFiltering === true ? frameCounter++ : 0;
      packSsgiTraceUniforms(
        {
          proj: options.getProjection(frame),
          view: options.getView(frame),
          width: Math.max(1, Math.round(w * scale)),
          height: Math.max(1, Math.round(h * scale)),
          config: cfg,
          normalEncodingOverride: options.getNormalEncoding?.(frame),
          useGBufferNormal: normalTexture !== undefined,
          useHzb: useHzbBinding,
          frameIndex: fid,
        },
        uboF32,
      );
      const slice = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      b.bindSampler(1, resources.sampler);
      res.bindTexture(b, 2, beauty);
      res.bindTexture(b, 3, depthView);
      res.bindTexture(b, 4, normalTexture ?? fallbackTexture);
      if (useHzbBinding && hzbTexture !== undefined) res.bindTexture(b, 5, hzbTexture);
      bgId = b.finish();
    },
    encode: (pass, frame) => {
      if (bgId === 0) return;
      const msaa = options.isMsaaDepth?.(frame) === true;
      const shader = useHzbBinding
        ? msaa
          ? resources.traceMsaaHzbShader
          : resources.traceSingleHzbShader
        : msaa
          ? resources.traceMsaaShader
          : resources.traceSingleShader;
      pass.drawFullscreen(shader, bgId);
    },
  });
  if (!traceRes.ok) return traceRes;

  if (!hasTemporalPass) return ok(undefined);
  return installSsgiTemporalPasses(builder, options, traceAoTarget, traceGiTarget, staticScale);
}

/**
 * Creates a first-class SSGI `KernelRenderFeature` (`kernel.ssgi`) for `KernelStandardSceneRenderer`:
 * - Automatically consumes shared `targets.extras.hzb` when present (graceful raw-depth fallback)
 * - Publishes `targets.extras.ssgiAo` and `targets.extras.ssgiGi` for downstream passes / TemporalUpscaler
 * - Suppresses redundant standalone `kernel.gtao` in `standard-graph.ts` when active
 */
export function createSsgiKernelFeature(
  assets: KernelAssetApi,
  options: SsgiKernelFeatureOptions = {},
): Result<SsgiKernelFeatureHandle, KernelError> {
  const aoFormat = options.aoFormat ?? 'rgba8unorm';
  const giFormat = options.giFormat ?? 'rgba16float';
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const gpuRes = createSsgiGpuResources(assets, aoFormat, giFormat, hdrFormat);
  if (!gpuRes.ok) return gpuRes;

  const resources = gpuRes.value;
  const prefix = options.name ?? FEATURE_SSGI;
  const scale = options.scale ?? 1;
  const scaleOpt = scale !== 1 ? { scale } : {};
  const applyUboF32 = new Float32Array(4);
  const applyUboBytes = new Uint8Array(applyUboF32.buffer);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const sourceDepth = targets.extras?.['opaque-depth'] ?? targets.sceneDepth;
      if (sourceDepth === undefined) return ok(undefined);
      const colorIn = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
      const pyramid = readKernelDepthPyramidPlan(targets);
      const hzbTexture = pyramid?.paddedView === true ? targets.extras?.hzb : undefined;

      const aoOutRes = builder.createTexture(`${prefix}.ao`, { format: aoFormat, ...scaleOpt });
      if (!aoOutRes.ok) return aoOutRes;
      const giOutRes = builder.createTexture(`${prefix}.gi`, { format: giFormat, ...scaleOpt });
      if (!giOutRes.ok) return giOutRes;

      const ssgiRes = installSsgiPasses<KernelStandardPipelineFrame>(builder, {
        prefix,
        beauty: colorIn,
        depthView,
        normalTexture: targets.extras?.gbufNormal,
        hzbTexture,
        velocityTexture: targets.extras?.deferredGbufVelocity,
        fallbackTexture: colorIn,
        destinationAo: aoOutRes.value,
        destinationGi: giOutRes.value,
        resources,
        config:
          pyramid?.paddedView === true
            ? {
                ...options,
                hzbMode: options.hzbMode ?? 'linear-view',
                hzbMaxMip: Math.min(options.hzbMaxMip ?? Infinity, pyramid.mipLevelCount - 1),
              }
            : options,
        getProjection: (frame) => frame.camera.proj,
        getView: (frame) => frame.camera.view,
        getViewProj: (frame) => frame.camera.viewProj,
        getScreenSize: (frame) => [frame.width, frame.height],
        getNormalEncoding: (frame) => options.normalEncoding ?? frame.gbufferNormalMode,
        isMsaaDepth: (frame) => sourceDepth !== targets.resolvedDepth && frame.sampleCount === 4,
        historyPool: options.historyPool,
        historyKey: `${prefix}.history`,
      });
      if (!ssgiRes.ok) return ssgiRes;

      targets.setExtra?.(SSGI_AO_EXTRA_KEY, aoOutRes.value);
      targets.setExtra?.(SSGI_GI_EXTRA_KEY, giOutRes.value);
      if (options.applyMode === 'outputs-only') return ok(undefined);

      const colorOutRes = builder.createTexture(`${prefix}.lit`, { format: hdrFormat });
      if (!colorOutRes.ok) return colorOutRes;

      const gbufDiffuse = targets.extras?.gbufDiffuse ?? targets.extras?.deferredGbufAlbedo;
      const applyReads: KernelGraphTextureRef[] = [colorIn, aoOutRes.value, giOutRes.value];
      if (gbufDiffuse !== undefined) appendUniqueRef(applyReads, gbufDiffuse);

      let applyBg = 0 as BindingSetId;
      const applyRes = builder.addRasterPass(`${prefix}.apply`, {
        reads: applyReads,
        colorAttachments: [
          {
            target: colorOutRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare: (frame, res) => {
          applyUboF32[0] =
            frame.camera.skipAmbientOcclusion === true ? 0 : (options.aoStrength ?? 1.0);
          applyUboF32[1] = options.giStrength ?? 1.0;
          applyUboF32[2] = options.multiBounce === false ? 0 : 1;
          applyUboF32[3] = gbufDiffuse !== undefined ? 1 : 0;
          const slice = res.writeUniform(applyUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          b.bindSampler(1, resources.sampler);
          res.bindTexture(b, 2, colorIn);
          res.bindTexture(b, 3, aoOutRes.value);
          res.bindTexture(b, 4, giOutRes.value);
          res.bindTexture(b, 5, gbufDiffuse ?? colorIn);
          applyBg = b.finish();
        },
        encode: (pass) => {
          if (applyBg === 0) return;
          pass.drawFullscreen(resources.applyShader, applyBg);
        },
      });
      if (!applyRes.ok) return applyRes;

      targets.setCurrentColor?.(colorOutRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    dispose() {
      resources.dispose();
    },
  });
}
