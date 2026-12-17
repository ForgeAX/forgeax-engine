// Native Hardware Ray-Traced UE 5.8.1-grounded Lumen Screen-Probe GI, Sparse Indirection
// 4-Clipmap World Radiance Cache, Multi-Mip Closest/Furthest HZB, Bent-Normal Short-Range GTAO,
// Adaptive Screen Probes, Wave-Compacted HWRT with Sparse RC 2*sqrt(3)*CellSize Cutoff,
// SH3 -> 6x6+2 Octahedral Irradiance, Mipmapped Rough Specular & GGX Reflections.

import type { KernelAssetApi } from '../../contract.js';
import {
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
} from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { kernelMat4Invert, kernelMat4Multiply } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  HZB_MIP_COUNT,
  SP_OCT_MIP_TILE,
  SP_OCT_RES,
  SP_TILE_SIZE,
  WGSL_LUMEN_COMPOSITE_V2,
  WGSL_LUMEN_GI_RESOLVE,
  WGSL_LUMEN_HZB_BUILD,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_RESOLVE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_REFL_TRACE_V2,
  WGSL_LUMEN_SHORT_RANGE_AO,
  WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL,
  WGSL_LUMEN_SP_ADAPTIVE_SPAWN,
  WGSL_LUMEN_SP_COMPOSITE_OCT,
  WGSL_LUMEN_SP_FILTER_OCT,
  WGSL_LUMEN_SP_GATHER,
  WGSL_LUMEN_SP_OCT_MIP,
  WGSL_LUMEN_SP_PLACE_UNIFORM,
  WGSL_LUMEN_SP_PROJECT_SH,
  WGSL_LUMEN_SP_SETUP_INDIRECT,
  WGSL_LUMEN_SP_TRACE_HWRT,
} from './lumen-screen-probe-shaders.js';
import {
  addSparseRcGraphPasses,
  beginSparseRcFrame,
  createSparseRcResources,
  destroySparseRcResources,
  finishSparseRcFrame,
  getSparseRcCurrIndirId,
  importSparseRcHandles,
  packAndUploadSparseRcUniforms,
  resetSparseRcState,
  type SparseRcGraphHandles,
  type SparseRcResources,
} from './lumen-sparse-rc-passes.js';

export type LumenHwrtGiMode = 'off' | 'irradiance-field' | 'screen-probe';

export interface LumenHwrtRuntimeParams {
  readonly giEnabled?: boolean | undefined;
  readonly mode?: LumenHwrtGiMode | undefined;
  readonly hardwareRayQuery?: boolean | undefined;
  readonly reflectionsEnabled?: boolean | undefined;
  readonly giIntensity?: number | undefined;
  readonly reflectionsIntensity?: number | undefined;
  readonly raysPerProbe?: 1 | 2 | 3 | 4 | undefined;
  readonly maxDistance?: number | undefined;
  readonly maxReflectionRoughness?: number | undefined;
  readonly temporalAlpha?: number | undefined;
  readonly bounceFill?: number | undefined;
  readonly aoRadius?: number | undefined;
  readonly aoIntensity?: number | undefined;
  readonly skyColor?: readonly [number, number, number] | undefined;
  readonly skyIntensity?: number | undefined;
  readonly rcMaxProbes?: number | undefined;
  readonly rcTraceBudget?: number | undefined;
}

export interface LumenHwrtKernelFeatureOptions extends LumenHwrtRuntimeParams {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool: TemporalHistoryPool;
}

export interface LumenHwrtKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setParams(params: LumenHwrtRuntimeParams): void;
  resetHistory(): void;
  getRcStatsBufferId(): BufferId;
  dispose(): void;
}

const STORAGE_TEX_USAGE = 0x01 | 0x02 | 0x04 | 0x08 | 0x10; // COPY_SRC|COPY_DST|TEXTURE|STORAGE|RENDER
const SCRATCH_STORAGE_USAGE = 0x04 | 0x08; // TEXTURE_BINDING | STORAGE_BINDING
const STORAGE_BUF_USAGE = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_BUF_USAGE = 0x100 | STORAGE_BUF_USAGE;

type ComputeShaderKey =
  | 'hzb'
  | 'shortAo'
  | 'shortAoTemporal'
  | 'spPlace'
  | 'spAdaptive'
  | 'spGather'
  | 'spSetupIndirect'
  | 'spTraceHwrt'
  | 'spComposite'
  | 'spFilterOct'
  | 'spProject'
  | 'spOctMip'
  | 'giResolve'
  | 'reflTrace'
  | 'reflTraceHwrt'
  | 'reflResolve'
  | 'reflDenoise'
  | 'reflSpatial';

const COMPUTE_SPECS: readonly (readonly [ComputeShaderKey, string, string])[] = [
  ['hzb', WGSL_LUMEN_HZB_BUILD, 'hzb'],
  ['shortAo', WGSL_LUMEN_SHORT_RANGE_AO, 'short-ao'],
  ['shortAoTemporal', WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL, 'short-ao-temporal'],
  ['spPlace', WGSL_LUMEN_SP_PLACE_UNIFORM, 'sp-place'],
  ['spAdaptive', WGSL_LUMEN_SP_ADAPTIVE_SPAWN, 'sp-adaptive'],
  ['spGather', WGSL_LUMEN_SP_GATHER, 'sp-gather'],
  ['spSetupIndirect', WGSL_LUMEN_SP_SETUP_INDIRECT, 'sp-setup-indirect'],
  ['spTraceHwrt', WGSL_LUMEN_SP_TRACE_HWRT, 'sp-trace-hwrt'],
  ['spComposite', WGSL_LUMEN_SP_COMPOSITE_OCT, 'sp-composite'],
  ['spFilterOct', WGSL_LUMEN_SP_FILTER_OCT, 'sp-filter-oct'],
  ['spProject', WGSL_LUMEN_SP_PROJECT_SH, 'sp-project'],
  ['spOctMip', WGSL_LUMEN_SP_OCT_MIP, 'sp-oct-mip'],
  ['giResolve', WGSL_LUMEN_GI_RESOLVE, 'gi-resolve'],
  ['reflTrace', WGSL_LUMEN_REFL_TRACE_V2, 'refl-trace'],
  ['reflTraceHwrt', WGSL_LUMEN_REFL_TRACE_HWRT, 'refl-trace-hwrt'],
  ['reflResolve', WGSL_LUMEN_REFL_RESOLVE, 'refl-resolve'],
  ['reflDenoise', WGSL_LUMEN_REFL_DENOISE, 'refl-denoise'],
  ['reflSpatial', WGSL_LUMEN_REFL_SPATIAL, 'refl-spatial'],
];

type LumenShaderSet = Readonly<Record<ComputeShaderKey, ShaderProgramId>> & {
  readonly composite: ShaderProgramId;
  readonly linearSampler: SamplerId;
};

const SP_BUF_KEYS = [
  'spCtrl',
  'spIndirectArgs',
  'spProbeHdr0',
  'spProbeHdr1',
  'spProbeSpeed',
  'spAdaptiveHeader',
  'spAdaptiveIndices',
  'spAdaptiveTile',
  'spRayMeta',
  'spTraceRad',
  'spHwrtRays',
  'reflCtrl',
  'reflIndirectArgs',
  'reflHwrtRays',
] as const;
type SpBufferKey = (typeof SP_BUF_KEYS)[number];
const ZERO_U32_4 = new Uint8Array(16);

interface ProbeScratchAtlas {
  hzbW: number;
  hzbH: number;
  gridW: number;
  gridH: number;
  atlasH: number;
  maxAdaptive: number;
  maxHwrtRays: number;
  hzb: TextureId | 0;
  spOct: TextureId | 0;
  spOctFilt: TextureId | 0;
  spIrr: TextureId | 0;
  spOctMip: TextureId | 0;
  bufs: Record<SpBufferKey, BufferId | 0>;
}

interface LumenMutableState {
  mode: LumenHwrtGiMode;
  giEnabled: boolean;
  hardwareRayQuery: boolean;
  reflectionsEnabled: boolean;
  giIntensity: number;
  reflectionsIntensity: number;
  raysPerProbe: number;
  maxDistance: number;
  maxReflectionRoughness: number;
  temporalAlpha: number;
  bounceFill: number;
  aoRadius: number;
  aoIntensity: number;
  skyColor: readonly [number, number, number] | undefined;
  skyIntensity: number | undefined;
  frameIndex: number;
  historyValid: boolean;
  probeGridW: number;
  probeGridH: number;
  probeAtlasH: number;
  maxAdaptiveProbes: number;
  maxSpHwrtRays: number;
}

type HistoryKey =
  | 'gi'
  | 'giGeom'
  | 'roughSpec'
  | 'refl'
  | 'reflMeta'
  | 'spOctHist'
  | 'spHdr0'
  | 'shortAo';
type LumenHistorySlots = Record<HistoryKey, TemporalHistorySlot | undefined>;

const HISTORY_NAMES: readonly (readonly [HistoryKey, string])[] = [
  ['gi', 'gi-history'],
  ['giGeom', 'gi-geom-history'],
  ['roughSpec', 'rough-spec-history'],
  ['refl', 'refl-history'],
  ['reflMeta', 'refl-meta-history'],
  ['spOctHist', 'sp-oct-hist'],
  ['spHdr0', 'sp-hdr0-hist'],
  ['shortAo', 'short-ao-history'],
];

function registerLumenShaders(
  assets: KernelAssetApi,
  name: string,
  hdrFormat: GPUTextureFormat,
): Result<LumenShaderSet, KernelError> {
  const created: ShaderProgramId[] = [];
  const out = {} as Record<ComputeShaderKey, ShaderProgramId>;
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  for (const [key, code, tag] of COMPUTE_SPECS) {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.${tag}`,
    });
    if (!r.ok) {
      cleanup();
      return r;
    }
    created.push(r.value);
    out[key] = r.value;
  }
  const comp = assets.registerShaderProgram({
    code: WGSL_LUMEN_COMPOSITE_V2,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.composite`,
  });
  if (!comp.ok) {
    cleanup();
    return comp;
  }
  created.push(comp.value);
  const samp = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear`,
  });
  if (!samp.ok) {
    cleanup();
    return samp;
  }
  return ok({ ...out, composite: comp.value, linearSampler: samp.value });
}

function destroyLumenShaders(assets: KernelAssetApi, s: LumenShaderSet): void {
  for (const [key] of COMPUTE_SPECS) assets.destroyShaderProgram(s[key]);
  assets.destroyShaderProgram(s.composite);
  assets.destroySampler(s.linearSampler);
}

function emptySpBufs(): Record<SpBufferKey, BufferId | 0> {
  return Object.fromEntries(SP_BUF_KEYS.map((k) => [k, 0])) as Record<SpBufferKey, BufferId | 0>;
}

function destroyProbeScratch(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  for (const id of [a.hzb, a.spOct, a.spOctFilt, a.spIrr, a.spOctMip]) {
    if (id !== 0) assets.destroyTexture(id);
  }
  for (const k of SP_BUF_KEYS) {
    if (a.bufs[k] !== 0) assets.destroyBuffer(a.bufs[k] as BufferId);
    a.bufs[k] = 0;
  }
  a.hzb = 0;
  a.spOct = 0;
  a.spOctFilt = 0;
  a.spIrr = 0;
  a.spOctMip = 0;
  a.hzbW = 0;
  a.hzbH = 0;
  a.gridW = 0;
  a.gridH = 0;
  a.atlasH = 0;
}

function ensureProbeScratch(
  assets: KernelAssetApi,
  name: string,
  a: ProbeScratchAtlas,
  hzbW: number,
  hzbH: number,
  gridW: number,
  gridH: number,
): void {
  const mkTex = (w: number, h: number, tag: string, mipLevelCount = 1): TextureId | 0 => {
    const r = assets.createTexture({
      width: Math.max(1, w),
      height: Math.max(1, h),
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: SCRATCH_STORAGE_USAGE,
      ...(mipLevelCount > 1 ? { mipLevelCount } : {}),
      label: `${name}.${tag}`,
    });
    return r.ok ? r.value : 0;
  };
  if (a.hzbW !== hzbW || a.hzbH !== hzbH || a.hzb === 0) {
    if (a.hzb !== 0) assets.destroyTexture(a.hzb);
    a.hzbW = hzbW;
    a.hzbH = hzbH;
    a.hzb = mkTex(hzbW, hzbH, 'hzb', HZB_MIP_COUNT);
  }
  if (a.gridW === gridW && a.gridH === gridH && a.spOct !== 0) return;
  for (const id of [a.spOct, a.spOctFilt, a.spIrr, a.spOctMip]) {
    if (id !== 0) assets.destroyTexture(id);
  }
  for (const k of SP_BUF_KEYS) {
    if (a.bufs[k] !== 0) assets.destroyBuffer(a.bufs[k] as BufferId);
  }
  const adaptiveRows = Math.max(1, Math.ceil(gridH / 2));
  const atlasH = gridH + adaptiveRows;
  const uniformCount = gridW * gridH;
  const maxAdaptive = gridW * adaptiveRows;
  const totalProbes = gridW * atlasH;
  const maxHwrtRays = totalProbes * 64;
  a.gridW = gridW;
  a.gridH = gridH;
  a.atlasH = atlasH;
  a.maxAdaptive = maxAdaptive;
  a.maxHwrtRays = maxHwrtRays;
  a.spOct = mkTex(gridW * SP_OCT_RES, atlasH * SP_OCT_RES, 'sp-oct');
  a.spOctFilt = mkTex(gridW * SP_OCT_RES, atlasH * SP_OCT_RES, 'sp-oct-filt');
  a.spIrr = mkTex(gridW * SP_OCT_RES, atlasH * SP_OCT_RES, 'sp-irr');
  a.spOctMip = mkTex(gridW * SP_OCT_MIP_TILE, atlasH * SP_OCT_MIP_TILE, 'sp-oct-mip', 3);

  const bufSpecs: readonly (readonly [SpBufferKey, number, number])[] = [
    ['spCtrl', 64, STORAGE_BUF_USAGE],
    ['spIndirectArgs', 64, INDIRECT_BUF_USAGE],
    ['spProbeHdr0', totalProbes * 16, STORAGE_BUF_USAGE],
    ['spProbeHdr1', totalProbes * 16, STORAGE_BUF_USAGE],
    ['spProbeSpeed', totalProbes * 4, STORAGE_BUF_USAGE],
    ['spAdaptiveHeader', uniformCount * 4, STORAGE_BUF_USAGE],
    ['spAdaptiveIndices', uniformCount * 8, STORAGE_BUF_USAGE],
    ['spAdaptiveTile', maxAdaptive * 4, STORAGE_BUF_USAGE],
    ['spRayMeta', totalProbes * 64 * 4, STORAGE_BUF_USAGE],
    ['spTraceRad', totalProbes * 64 * 16, STORAGE_BUF_USAGE],
    ['spHwrtRays', maxHwrtRays * 48, STORAGE_BUF_USAGE],
    ['reflCtrl', 64, STORAGE_BUF_USAGE],
    ['reflIndirectArgs', 64, INDIRECT_BUF_USAGE],
    ['reflHwrtRays', Math.max(1, hzbW * hzbH) * 48, STORAGE_BUF_USAGE],
  ];
  for (const [k, size, usage] of bufSpecs) {
    const r = assets.createBuffer({ size: Math.max(64, size), usage, label: `${name}.${k}` });
    a.bufs[k] = r.ok ? r.value : 0;
  }
}

function resolveRenderDims(frame: KernelStandardPipelineFrame): { rw: number; rh: number } {
  const sc =
    frame.renderScale !== undefined && frame.renderScale < 0.999
      ? Math.max(0.5, Math.min(1, frame.renderScale))
      : 1;
  return {
    rw: Math.max(1, Math.round(frame.width * sc)),
    rh: Math.max(1, Math.round(frame.height * sc)),
  };
}

function extractPrimarySun(frame: KernelStandardPipelineFrame) {
  const lights = frame.lights;
  if (lights !== undefined) {
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l !== undefined && l.kind === 'directional' && l.direction !== undefined) {
        const [lx, ly, lz] = l.direction;
        const len = Math.hypot(lx, ly, lz) || 1;
        return {
          dx: -lx / len,
          dy: -ly / len,
          dz: -lz / len,
          intensity: l.intensity,
          r: l.color[0],
          g: l.color[1],
          b: l.color[2],
        };
      }
    }
  }
  const d = frame.fallbackLightDir;
  const c = frame.fallbackLightColorIntensity;
  const len = Math.hypot(d[0], d[1], d[2]) || 1;
  return {
    dx: d[0] / len,
    dy: d[1] / len,
    dz: d[2] / len,
    intensity: c[3],
    r: c[0],
    g: c[1],
    b: c[2],
  };
}

function packLumenViewMatrices(
  frame: KernelStandardPipelineFrame,
  historyValid: boolean,
  prevUnjitteredVp: Float32Array,
  sc: readonly [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array],
  uboF32: Float32Array,
): void {
  const [invVp, invUnjit, clipToPrev, invView, identity] = sc;
  const currVp = frame.camera.viewProj;
  const unjitVp = frame.camera.unjitteredViewProj ?? currVp;
  kernelMat4Invert(currVp, invVp);
  if (historyValid) {
    kernelMat4Invert(unjitVp, invUnjit);
    kernelMat4Multiply(prevUnjitteredVp, invUnjit, clipToPrev);
  } else {
    clipToPrev.set(identity);
  }
  if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
    kernelMat4Invert(frame.camera.view, invView);
  } else {
    invView.set(identity);
  }
  uboF32.set(currVp, 0);
  uboF32.set(invVp, 16);
  uboF32.set(historyValid ? prevUnjitteredVp : unjitVp, 32);
  uboF32.set(invView, 48);
  uboF32.set(clipToPrev, 116);
}

function packLumenUniforms(
  frame: KernelStandardPipelineFrame,
  state: LumenMutableState,
  prevUnjitteredVp: Float32Array,
  prevCamPos: readonly [number, number, number],
  sc: readonly [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array],
  uboF32: Float32Array,
): void {
  packLumenViewMatrices(frame, state.historyValid, prevUnjitteredVp, sc, uboF32);

  const sun = extractPrimarySun(frame);
  const { rw, rh } = resolveRenderDims(frame);
  const nMode =
    frame.gbufferNormalMode === 'view-packed' ? 1 : frame.gbufferNormalMode === 'world' ? 2 : 0;
  const modeCode = state.mode === 'off' ? 0 : state.mode === 'irradiance-field' ? 1 : 2;
  const useSky = state.skyColor !== undefined && (state.skyIntensity ?? 1) > 0;
  const sky = useSky && state.skyColor !== undefined ? state.skyColor : frame.fallbackAmbient;

  const v4 = (off: number, x: number, y: number, z: number, w: number) => {
    uboF32[off] = x;
    uboF32[off + 1] = y;
    uboF32[off + 2] = z;
    uboF32[off + 3] = w;
  };
  const p = frame.camera.position;
  const pp = state.historyValid ? prevCamPos : p;
  v4(64, p[0], p[1], p[2], state.maxDistance);
  v4(68, sun.dx, sun.dy, sun.dz, sun.intensity);
  v4(72, sun.r, sun.g, sun.b, state.bounceFill);
  v4(76, sky[0], sky[1], sky[2], useSky ? (state.skyIntensity ?? 1.0) : frame.fallbackAmbient[3]);
  v4(80, rw, rh, state.frameIndex, nMode);
  v4(84, state.giIntensity, state.raysPerProbe, modeCode, state.temporalAlpha);
  v4(
    88,
    state.reflectionsIntensity,
    state.maxReflectionRoughness,
    state.mode !== 'off' && state.reflectionsEnabled ? 1 : 0,
    state.historyValid ? 1 : 0,
  );
  v4(92, state.probeGridW, state.probeGridH, state.hardwareRayQuery ? 1 : 0, state.aoRadius);
  v4(96, state.probeAtlasH, state.maxAdaptiveProbes, state.maxSpHwrtRays, 0);
  uboF32.fill(0, 100, 111);
  uboF32[111] = state.aoIntensity;
  v4(112, pp[0], pp[1], pp[2], 0);
}

const RUNTIME_PARAM_KEYS = [
  'hardwareRayQuery',
  'reflectionsEnabled',
  'giIntensity',
  'reflectionsIntensity',
  'raysPerProbe',
  'maxDistance',
  'maxReflectionRoughness',
  'temporalAlpha',
  'bounceFill',
  'aoRadius',
  'aoIntensity',
  'skyColor',
  'skyIntensity',
] as const;

function applyLumenRuntimeParams(state: LumenMutableState, params: LumenHwrtRuntimeParams): void {
  if (params.mode !== undefined) {
    state.mode = params.mode;
    state.giEnabled = params.mode !== 'off';
  } else if (params.giEnabled !== undefined) {
    state.giEnabled = params.giEnabled;
    state.mode = params.giEnabled ? (state.mode === 'off' ? 'screen-probe' : state.mode) : 'off';
  }
  const s = state as unknown as Record<string, unknown>;
  const p = params as unknown as Record<string, unknown>;
  for (const k of RUNTIME_PARAM_KEYS) {
    if (p[k] !== undefined) s[k] = p[k];
  }
}

type HistPair = {
  readonly read: KernelGraphTextureHandle;
  readonly write: KernelGraphTextureHandle;
};

interface LumenGraphHandles {
  readonly srcColor: KernelGraphTextureHandle;
  readonly depthView: KernelGraphTextureViewHandle;
  readonly gbufNormal: KernelGraphTextureHandle;
  readonly gbufDiffuse: KernelGraphTextureHandle;
  readonly gbufMetalRough: KernelGraphTextureHandle;
  readonly sceneVelocity: KernelGraphTextureHandle;
  readonly hzb: KernelGraphTextureHandle;
  readonly shortAoRaw: KernelGraphTextureHandle;
  readonly rc: SparseRcGraphHandles;
  readonly spBufs: Readonly<Record<SpBufferKey, KernelGraphBufferHandle>>;
  readonly hist: Readonly<Record<HistoryKey, HistPair>>;
  readonly spOct: KernelGraphTextureHandle;
  readonly spOctFilt: KernelGraphTextureHandle;
  readonly spIrr: KernelGraphTextureHandle;
  readonly spOctMip: KernelGraphTextureHandle;
  readonly reflRaw: KernelGraphTextureHandle;
  readonly reflRay: KernelGraphTextureHandle;
  readonly reflResolved: KernelGraphTextureHandle;
  readonly reflFilt: KernelGraphTextureHandle;
  readonly outColor: KernelGraphTextureHandle;
}

function importLumenScratchAndHistory(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  slots: LumenHistorySlots,
  scratch: ProbeScratchAtlas,
): Result<
  { readonly sc: KernelGraphTextureHandle[]; readonly hist: Record<HistoryKey, HistPair> },
  KernelError
> {
  const impTex = (tag: string, pick: () => TextureId | 0, mips = 1) =>
    builder.importTexture(
      `${name}.${tag}`,
      mips > 1 ? { format: 'rgba16float', mipLevelCount: mips } : { format: 'rgba16float' },
      (f) => {
        ensureFrameResources(f);
        return pick() as never;
      },
    );
  const scSpecs: readonly (readonly [string, () => TextureId | 0, number?])[] = [
    ['hzb', () => scratch.hzb, HZB_MIP_COUNT],
    ['sp-oct', () => scratch.spOct],
    ['sp-oct-filt', () => scratch.spOctFilt],
    ['sp-irr', () => scratch.spIrr],
    ['sp-oct-mip', () => scratch.spOctMip, 3],
  ];
  const sc: KernelGraphTextureHandle[] = [];
  for (const [tag, pick, mips] of scSpecs) {
    const r = impTex(tag, pick, mips);
    if (!r.ok) return r;
    sc.push(r.value);
  }
  const hist = {} as Record<HistoryKey, HistPair>;
  for (const [k, tag] of HISTORY_NAMES) {
    const rd = impTex(`${tag}-read`, () => slots[k]?.read ?? 0);
    if (!rd.ok) return rd;
    const wr = impTex(`${tag}-write`, () => slots[k]?.write ?? 0);
    if (!wr.ok) return wr;
    hist[k] = { read: rd.value, write: wr.value };
  }
  return ok({ sc, hist });
}

function importLumenVelocity(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  dummyVelocityTex: TextureId,
): Result<KernelGraphTextureHandle, KernelError> {
  const extraVel = targets.extras?.sceneVelocity;
  if (extraVel !== undefined && (extraVel.format === 'r32uint' || extraVel.format === 'rg32uint')) {
    return ok(extraVel);
  }
  return builder.importTexture(
    `${name}.dummy-velocity`,
    { format: 'r32uint', width: 1, height: 1 },
    () => dummyVelocityTex as never,
  );
}

function importLumenHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  hdrFormat: GPUTextureFormat,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  slots: LumenHistorySlots,
  scratch: ProbeScratchAtlas,
  rc: SparseRcResources,
  dummyVelocityTex: TextureId,
): Result<LumenGraphHandles | undefined, KernelError> {
  const gbufNormal = targets.extras?.gbufNormal;
  const gbufDiffuse = targets.extras?.gbufDiffuse;
  const gbufMetalRough = targets.extras?.gbufMetalRough;
  const depthSource = targets.extras?.gbufDepth ?? targets.sceneDepth;
  if (!depthSource || !gbufNormal || !gbufDiffuse || !gbufMetalRough) return ok(undefined);

  const sceneScale =
    targets.sceneScale !== undefined && targets.sceneScale < 0.999
      ? Math.max(0.5, Math.min(1, targets.sceneScale))
      : 1;
  const srcColor = targets.currentColor ?? targets.sceneColor;
  const depthView = builder.view(depthSource, { aspect: 'depth-only' });

  const velRes = importLumenVelocity(builder, targets, name, dummyVelocityTex);
  if (!velRes.ok) return velRes;
  const sceneVelocity = velRes.value;

  const rcRes = importSparseRcHandles(builder, name, rc);
  if (!rcRes.ok) return rcRes;

  const fullScale = sceneScale < 0.999 ? sceneScale : undefined;
  const transSpecs: readonly (readonly [string, GPUTextureFormat, number | undefined])[] = [
    ['short-ao-raw', 'rgba16float', sceneScale * 0.5],
    ['refl-raw', 'rgba16float', sceneScale * 0.5],
    ['refl-ray', 'rgba16float', sceneScale * 0.5],
    ['refl-resolved', 'rgba16float', fullScale],
    ['refl-filt', 'rgba16float', fullScale],
    ['output', hdrFormat, fullScale],
  ];
  const tr: KernelGraphTextureHandle[] = [];
  for (const [tag, fmt, scale] of transSpecs) {
    const r = builder.createTexture(`${name}.${tag}`, {
      format: fmt,
      ...(scale !== undefined ? { scale } : {}),
    });
    if (!r.ok) return r;
    tr.push(r.value);
  }

  const spBufs = {} as Record<SpBufferKey, KernelGraphBufferHandle>;
  for (const k of SP_BUF_KEYS) {
    const r = builder.importBuffer(`${name}.${k}`, (f) => {
      ensureFrameResources(f);
      return scratch.bufs[k] as never;
    });
    if (!r.ok) return r;
    spBufs[k] = r.value;
  }

  const impRes = importLumenScratchAndHistory(builder, name, ensureFrameResources, slots, scratch);
  if (!impRes.ok) return impRes;
  const { sc, hist } = impRes.value;

  return ok({
    srcColor,
    depthView,
    gbufNormal,
    gbufDiffuse,
    gbufMetalRough,
    sceneVelocity,
    hzb: sc[0] as KernelGraphTextureHandle,
    shortAoRaw: tr[0] as KernelGraphTextureHandle,
    rc: rcRes.value,
    spBufs,
    hist,
    spOct: sc[1] as KernelGraphTextureHandle,
    spOctFilt: sc[2] as KernelGraphTextureHandle,
    spIrr: sc[3] as KernelGraphTextureHandle,
    spOctMip: sc[4] as KernelGraphTextureHandle,
    reflRaw: tr[1] as KernelGraphTextureHandle,
    reflRay: tr[2] as KernelGraphTextureHandle,
    reflResolved: tr[3] as KernelGraphTextureHandle,
    reflFilt: tr[4] as KernelGraphTextureHandle,
    outColor: tr[5] as KernelGraphTextureHandle,
  });
}

interface PassCtx {
  readonly name: string;
  readonly h: LumenGraphHandles;
  readonly shaders: LumenShaderSet;
  readonly rc: SparseRcResources;
  readonly scratch: ProbeScratchAtlas;
  readonly state: LumenMutableState;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
}

type SlotEntry =
  | KernelGraphTextureHandle
  | KernelGraphTextureViewHandle
  | { readonly k: 'b'; readonly id: BufferId }
  | { readonly k: 's'; readonly id: SamplerId }
  | { readonly k: 'rt' };
const bf = (id: BufferId): SlotEntry => ({ k: 'b', id });
const sm = (id: SamplerId): SlotEntry => ({ k: 's', id });
const RT: SlotEntry = { k: 'rt' };

type PassResources = Parameters<
  NonNullable<
    Parameters<
      KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addComputePass']
    >[1]['prepare']
  >
>[1];

function bindSeq(
  res: PassResources,
  ubo: { readonly offset: number; readonly length: number },
  entries: readonly SlotEntry[],
): BindingSetId {
  const b = res.beginBindingSet();
  b.bindUniformSlice(0, ubo.offset, ubo.length);
  let slot = 1;
  for (const e of entries) {
    if ('k' in e) {
      if (e.k === 'b') b.bindBuffer(slot++, e.id, 0);
      else if (e.k === 's') b.bindSampler(slot++, e.id);
      else {
        res.bindSceneTlas(b, slot);
        res.bindSceneRtInstances(b, slot + 1);
        res.bindSceneRtTriangles(b, slot + 2);
        slot += 3;
      }
    } else {
      res.bindTexture(b, slot++, e);
    }
  }
  return b.finish();
}

interface CompPassSpec {
  readonly tag: string;
  readonly shader: ShaderProgramId;
  readonly texR?: readonly (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[];
  readonly texW?: readonly (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[];
  readonly bufR?: readonly KernelGraphBufferHandle[];
  readonly bufW?: readonly KernelGraphBufferHandle[];
  readonly beforeBind?: (frame: KernelStandardPipelineFrame, res: PassResources) => void;
  readonly bind: () => readonly SlotEntry[];
  readonly groups?: (frame: KernelStandardPipelineFrame) => readonly [number, number] | undefined;
  readonly indirect?: () => BufferId | 0;
}

function addCompPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
  specs: readonly CompPassSpec[],
): Result<void, KernelError> {
  for (const s of specs) {
    let bg: BindingSetId | 0 = 0;
    const r = builder.addComputePass(`${ctx.name}.${s.tag}`, {
      ...(s.texR ? { textureReads: s.texR } : {}),
      ...(s.texW ? { textureWrites: s.texW } : {}),
      ...(s.bufR ? { bufferReads: s.bufR } : {}),
      ...(s.bufW ? { bufferWrites: s.bufW } : {}),
      prepare(frame, res) {
        s.beforeBind?.(frame, res);
        bg = bindSeq(res, ctx.getUbo(), s.bind());
      },
      encode(pass, frame) {
        if (bg === 0) return;
        if (s.indirect) {
          const id = s.indirect();
          if (id !== 0) pass.dispatchIndirect(s.shader, bg, id, 0);
          return;
        }
        const g = s.groups?.(frame);
        if (g !== undefined) pass.dispatch(s.shader, bg, 0, 0, g[0], g[1], 1);
      },
    });
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function halfGroups(frame: KernelStandardPipelineFrame): readonly [number, number] {
  const { rw, rh } = resolveRenderDims(frame);
  return [Math.ceil(((rw + 1) >>> 1) / 8), Math.ceil(((rh + 1) >>> 1) / 8)];
}

function addHzbAndShortAoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
  onPrepareUniforms: (frame: KernelStandardPipelineFrame, res: PassResources) => void,
): Result<void, KernelError> {
  const { h, shaders, scratch } = ctx;
  const hzbMips = [0, 1, 2, 3].map((m) =>
    builder.view(h.hzb, { baseMipLevel: m, mipLevelCount: 1 }),
  );
  return addCompPasses(builder, ctx, [
    {
      tag: 'hzb',
      shader: shaders.hzb,
      texR: [h.depthView],
      texW: hzbMips,
      bufW: [h.spBufs.spCtrl],
      beforeBind: onPrepareUniforms,
      bind: () => [h.depthView, ...hzbMips, bf(scratch.bufs.spCtrl as BufferId)],
      groups: () => [Math.ceil(scratch.hzbW / 8), Math.ceil(scratch.hzbH / 8)],
    },
    {
      tag: 'short-ao',
      shader: shaders.shortAo,
      texR: [h.depthView, h.hzb, h.gbufNormal],
      texW: [h.shortAoRaw],
      bind: () => [h.depthView, h.hzb, h.gbufNormal, h.shortAoRaw],
      groups: halfGroups,
    },
    {
      tag: 'short-ao-temporal',
      shader: shaders.shortAoTemporal,
      texR: [h.shortAoRaw, h.hist.shortAo.read, h.depthView, h.sceneVelocity],
      texW: [h.hist.shortAo.write],
      bind: () => [
        h.shortAoRaw,
        h.hist.shortAo.read,
        h.depthView,
        h.sceneVelocity,
        h.hist.shortAo.write,
      ],
      groups: halfGroups,
    },
  ]);
}

function addScreenProbeTracePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
): Result<void, KernelError> {
  const { h, shaders, rc, scratch, state } = ctx;
  const sb = h.spBufs;
  const sp = (k: SpBufferKey) => bf(scratch.bufs[k] as BufferId);
  const atlasG = () =>
    state.mode === 'screen-probe' ? ([state.probeGridW, state.probeAtlasH] as const) : undefined;
  return addCompPasses(builder, ctx, [
    {
      tag: 'sp-place',
      shader: shaders.spPlace,
      texR: [h.depthView, h.gbufNormal, h.hist.giGeom.read, h.sceneVelocity],
      texW: [h.hist.spHdr0.write],
      bufW: [sb.spProbeHdr0, sb.spProbeHdr1, sb.spProbeSpeed, sb.spAdaptiveHeader],
      bind: () => [
        h.depthView,
        h.gbufNormal,
        h.hist.giGeom.read,
        h.sceneVelocity,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spProbeSpeed'),
        sp('spAdaptiveHeader'),
        h.hist.spHdr0.write,
      ],
      groups: () =>
        state.mode === 'screen-probe'
          ? [Math.ceil(state.probeGridW / 8), Math.ceil(state.probeGridH / 8)]
          : undefined,
    },
    {
      tag: 'sp-adaptive',
      shader: shaders.spAdaptive,
      texR: [h.depthView, h.gbufNormal],
      bufW: [
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        sb.spProbeSpeed,
        sb.spCtrl,
        sb.spAdaptiveHeader,
        sb.spAdaptiveIndices,
        sb.spAdaptiveTile,
      ],
      bind: () => [
        h.depthView,
        h.gbufNormal,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spProbeSpeed'),
        sp('spCtrl'),
        sp('spAdaptiveHeader'),
        sp('spAdaptiveIndices'),
        sp('spAdaptiveTile'),
      ],
      groups: () =>
        state.mode === 'screen-probe' ? [state.probeGridW, state.probeGridH] : undefined,
    },
    {
      tag: 'sp-gather',
      shader: shaders.spGather,
      texR: [
        h.depthView,
        h.hzb,
        h.gbufNormal,
        h.srcColor,
        h.gbufDiffuse,
        h.hist.gi.read,
        h.hist.giGeom.read,
        h.sceneVelocity,
        h.hist.spOctHist.read,
        h.hist.spHdr0.read,
        h.rc.finalIrr,
        h.rc.finalRad,
        h.rc.occ,
      ],
      bufR: [
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        sb.spProbeSpeed,
        sb.spAdaptiveTile,
        h.rc.ubo,
        h.rc.indirCurr,
        h.rc.meta,
      ],
      bufW: [sb.spCtrl, sb.spRayMeta, sb.spTraceRad, sb.spHwrtRays],
      bind: () => [
        h.depthView,
        h.hzb,
        h.gbufNormal,
        h.srcColor,
        h.gbufDiffuse,
        h.hist.gi.read,
        h.hist.giGeom.read,
        h.sceneVelocity,
        h.hist.spOctHist.read,
        h.hist.spHdr0.read,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spProbeSpeed'),
        sp('spAdaptiveTile'),
        sp('spCtrl'),
        sp('spRayMeta'),
        sp('spTraceRad'),
        sp('spHwrtRays'),
        bf(rc.buffers.ubo),
        bf(getSparseRcCurrIndirId(rc)),
        bf(rc.buffers.meta),
        h.rc.finalIrr,
        h.rc.finalRad,
        h.rc.occ,
        sm(shaders.linearSampler),
      ],
      groups: atlasG,
    },
    {
      tag: 'sp-setup-indirect',
      shader: shaders.spSetupIndirect,
      bufW: [sb.spCtrl, sb.spIndirectArgs],
      bind: () => [sp('spCtrl'), sp('spIndirectArgs')],
      groups: () => [1, 1],
    },
    {
      tag: 'sp-trace-hwrt',
      shader: shaders.spTraceHwrt,
      texR: [h.rc.finalIrr, h.rc.finalRad, h.rc.occ],
      bufR: [
        sb.spHwrtRays,
        sb.spIndirectArgs,
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        h.rc.ubo,
        h.rc.indirCurr,
        h.rc.meta,
      ],
      bufW: [sb.spTraceRad],
      bind: () => [
        RT,
        sp('spHwrtRays'),
        sp('spIndirectArgs'),
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spTraceRad'),
        bf(rc.buffers.ubo),
        bf(getSparseRcCurrIndirId(rc)),
        bf(rc.buffers.meta),
        h.rc.finalIrr,
        h.rc.finalRad,
        h.rc.occ,
        sm(shaders.linearSampler),
      ],
      indirect: () =>
        state.mode === 'screen-probe' && state.hardwareRayQuery
          ? (scratch.bufs.spIndirectArgs as BufferId)
          : 0,
    },
    {
      tag: 'sp-composite',
      shader: shaders.spComposite,
      bufR: [sb.spTraceRad, sb.spRayMeta, sb.spCtrl],
      bufW: [sb.spProbeHdr1],
      texW: [h.spOct],
      bind: () => [sp('spTraceRad'), sp('spRayMeta'), sp('spCtrl'), sp('spProbeHdr1'), h.spOct],
      groups: atlasG,
    },
  ]);
}

function addScreenProbeFilterAndIntegratePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
): Result<void, KernelError> {
  const { h, shaders, rc, scratch, state } = ctx;
  const sb = h.spBufs;
  const sp = (k: SpBufferKey) => bf(scratch.bufs[k] as BufferId);
  const atlasG = () =>
    state.mode === 'screen-probe' ? ([state.probeGridW, state.probeAtlasH] as const) : undefined;
  const mipViews = [0, 1, 2].map((m) =>
    builder.view(h.spOctMip, { baseMipLevel: m, mipLevelCount: 1 }),
  );
  const spRad = h.hist.spOctHist.write;
  const filtSpecs: CompPassSpec[] = (
    [
      [h.spOct, h.spOctFilt],
      [h.spOctFilt, h.spOct],
      [h.spOct, h.hist.spOctHist.write],
    ] as const
  ).map(([inp, out], i) => ({
    tag: `sp-filter-oct${i}`,
    shader: shaders.spFilterOct,
    texR: [inp],
    bufR: [sb.spProbeHdr0, sb.spProbeHdr1, sb.spAdaptiveTile, sb.spCtrl],
    texW: [out],
    bind: () => [
      inp,
      sp('spProbeHdr0'),
      sp('spProbeHdr1'),
      sp('spAdaptiveTile'),
      sp('spCtrl'),
      out,
    ],
    groups: atlasG,
  }));
  return addCompPasses(builder, ctx, [
    ...filtSpecs,
    {
      tag: 'sp-project',
      shader: shaders.spProject,
      texR: [spRad],
      bufR: [sb.spProbeHdr1, sb.spCtrl],
      texW: [h.spIrr],
      bind: () => [spRad, sp('spProbeHdr1'), sp('spCtrl'), h.spIrr],
      groups: atlasG,
    },
    {
      tag: 'sp-oct-mip',
      shader: shaders.spOctMip,
      texR: [spRad],
      bufR: [sb.spProbeHdr1, sb.spCtrl],
      texW: mipViews,
      bind: () => [spRad, sp('spProbeHdr1'), sp('spCtrl'), ...mipViews],
      groups: atlasG,
    },
    {
      tag: 'gi-resolve',
      shader: shaders.giResolve,
      texR: [
        h.depthView,
        h.gbufNormal,
        h.spIrr,
        h.rc.finalIrr,
        h.rc.occ,
        h.hist.gi.read,
        h.hist.giGeom.read,
        h.hist.shortAo.write,
        h.sceneVelocity,
        h.gbufMetalRough,
        h.spOctMip,
        h.hist.roughSpec.read,
      ],
      bufR: [
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        sb.spAdaptiveHeader,
        sb.spAdaptiveIndices,
        h.rc.ubo,
        h.rc.indirCurr,
        h.rc.meta,
      ],
      texW: [h.hist.gi.write, h.hist.giGeom.write, h.hist.roughSpec.write],
      bind: () => [
        h.depthView,
        h.gbufNormal,
        h.spIrr,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        h.rc.finalIrr,
        h.hist.gi.read,
        h.hist.gi.write,
        h.hist.giGeom.read,
        h.hist.giGeom.write,
        h.hist.shortAo.write,
        h.sceneVelocity,
        h.gbufMetalRough,
        h.spOctMip,
        sm(shaders.linearSampler),
        h.hist.roughSpec.read,
        h.hist.roughSpec.write,
        bf(rc.buffers.ubo),
        bf(getSparseRcCurrIndirId(rc)),
        bf(rc.buffers.meta),
        h.rc.occ,
        sp('spAdaptiveHeader'),
        sp('spAdaptiveIndices'),
      ],
      groups: (frame) => {
        const { rw, rh } = resolveRenderDims(frame);
        return [Math.ceil(rw / 8), Math.ceil(rh / 8)];
      },
    },
  ]);
}

function addReflAndCompositePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
  onFrameComplete: (frame: KernelStandardPipelineFrame) => void,
): Result<void, KernelError> {
  const { name, h, shaders, rc, scratch, state, getUbo } = ctx;
  const sb = h.spBufs;
  const sp = (k: SpBufferKey) => bf(scratch.bufs[k] as BufferId);
  const fullGroups = (frame: KernelStandardPipelineFrame): readonly [number, number] => {
    const { rw, rh } = resolveRenderDims(frame);
    return [Math.ceil(rw / 8), Math.ceil(rh / 8)];
  };
  const geom3 = [h.depthView, h.gbufNormal, h.gbufMetalRough] as const;
  const rcTex3 = [h.rc.finalIrr, h.rc.finalRad, h.rc.occ] as const;
  const rcBuf3 = [h.rc.ubo, h.rc.indirCurr, h.rc.meta] as const;
  const rcBind = () => [
    bf(rc.buffers.ubo),
    bf(getSparseRcCurrIndirId(rc)),
    bf(rc.buffers.meta),
    ...rcTex3,
    sm(shaders.linearSampler),
  ];
  const r = addCompPasses(builder, ctx, [
    {
      tag: 'refl-trace',
      shader: shaders.reflTrace,
      texR: [
        ...geom3,
        h.hzb,
        h.srcColor,
        h.gbufDiffuse,
        h.hist.gi.read,
        h.hist.giGeom.read,
        ...rcTex3,
      ],
      bufR: rcBuf3,
      texW: [h.reflRaw, h.reflRay],
      bufW: [sb.reflCtrl, sb.reflHwrtRays],
      bind: () => [
        h.depthView,
        h.hzb,
        h.gbufNormal,
        h.gbufMetalRough,
        h.srcColor,
        h.gbufDiffuse,
        h.hist.gi.read,
        h.hist.giGeom.read,
        ...rcBind(),
        h.reflRaw,
        h.reflRay,
        sp('reflCtrl'),
        sp('reflHwrtRays'),
      ],
      groups: halfGroups,
    },
    {
      tag: 'refl-setup-indirect',
      shader: shaders.spSetupIndirect,
      bufW: [sb.reflCtrl, sb.reflIndirectArgs],
      bind: () => [sp('reflCtrl'), sp('reflIndirectArgs')],
      groups: () => [1, 1],
    },
    {
      tag: 'refl-trace-hwrt',
      shader: shaders.reflTraceHwrt,
      texR: [h.rc.finalIrr, h.rc.occ],
      bufR: [sb.reflCtrl, sb.reflHwrtRays, sb.reflIndirectArgs, ...rcBuf3],
      texW: [h.reflRaw],
      bind: () => [
        RT,
        sp('reflCtrl'),
        sp('reflHwrtRays'),
        bf(rc.buffers.ubo),
        bf(getSparseRcCurrIndirId(rc)),
        bf(rc.buffers.meta),
        h.rc.finalIrr,
        h.rc.occ,
        sm(shaders.linearSampler),
        h.reflRaw,
      ],
      indirect: () =>
        state.mode !== 'off' && state.reflectionsEnabled && state.hardwareRayQuery
          ? (scratch.bufs.reflIndirectArgs as BufferId)
          : 0,
    },
    {
      tag: 'refl-resolve',
      shader: shaders.reflResolve,
      texR: [h.reflRaw, h.reflRay, ...geom3],
      texW: [h.reflResolved],
      bind: () => [h.reflRaw, h.reflRay, ...geom3, h.reflResolved],
      groups: fullGroups,
    },
    {
      tag: 'refl-denoise',
      shader: shaders.reflDenoise,
      texR: [
        h.reflResolved,
        h.hist.refl.read,
        h.hist.reflMeta.read,
        ...geom3,
        h.hist.giGeom.read,
        h.sceneVelocity,
      ],
      texW: [h.hist.refl.write, h.hist.reflMeta.write],
      bind: () => [
        h.reflResolved,
        h.hist.refl.read,
        h.hist.reflMeta.read,
        ...geom3,
        h.hist.giGeom.read,
        h.hist.refl.write,
        h.hist.reflMeta.write,
        h.sceneVelocity,
      ],
      groups: fullGroups,
    },
    {
      tag: 'refl-spatial',
      shader: shaders.reflSpatial,
      texR: [h.hist.refl.write, h.hist.reflMeta.write, ...geom3],
      texW: [h.reflFilt],
      bind: () => [h.hist.refl.write, h.hist.reflMeta.write, ...geom3, h.reflFilt],
      groups: fullGroups,
    },
  ]);
  if (!r.ok) return r;

  let compBg: BindingSetId | 0 = 0;
  const compInputs = [
    h.srcColor,
    h.depthView,
    h.gbufNormal,
    h.gbufDiffuse,
    h.gbufMetalRough,
    h.hist.gi.write,
    h.reflFilt,
    h.hist.roughSpec.write,
  ] as const;
  return builder.addRasterPass(`${name}.composite`, {
    reads: compInputs,
    colorAttachments: [
      { target: h.outColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      compBg = bindSeq(res, getUbo(), compInputs);
      onFrameComplete(frame);
    },
    encode(pass) {
      if (compBg !== 0) pass.drawFullscreen(shaders.composite, compBg);
    },
  });
}

export function createLumenHwrtKernelFeature(
  assets: KernelAssetApi,
  options: LumenHwrtKernelFeatureOptions,
): Result<LumenHwrtKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'lumen-hwrt';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-opaque';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const historyPool = options.historyPool;

  const shadersRes = registerLumenShaders(assets, name, hdrFormat);
  if (!shadersRes.ok) return shadersRes;
  const shaders = shadersRes.value;

  const dummyVelRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_R32_UINT as TextureFormatCode,
      usage: 0x04 | 0x02,
      label: `${name}.dummy-velocity`,
    },
    new Uint8Array(4),
  );
  if (!dummyVelRes.ok) {
    destroyLumenShaders(assets, shaders);
    return dummyVelRes;
  }
  const dummyVelocityTex = dummyVelRes.value;
  const rcRes = createSparseRcResources(assets, name, options.rcMaxProbes, options.rcTraceBudget);
  if (!rcRes.ok) {
    assets.destroyTexture(dummyVelocityTex);
    destroyLumenShaders(assets, shaders);
    return rcRes;
  }
  const rc = rcRes.value;

  const initMode: LumenHwrtGiMode =
    options.mode ?? (options.giEnabled === false ? 'off' : 'screen-probe');
  const state: LumenMutableState = {
    mode: initMode,
    giEnabled: initMode !== 'off',
    hardwareRayQuery: options.hardwareRayQuery ?? true,
    reflectionsEnabled: options.reflectionsEnabled ?? true,
    giIntensity: options.giIntensity ?? 1.0,
    reflectionsIntensity: options.reflectionsIntensity ?? 1.0,
    raysPerProbe: options.raysPerProbe ?? 2,
    maxDistance: options.maxDistance ?? 48.0,
    maxReflectionRoughness: options.maxReflectionRoughness ?? 0.4,
    temporalAlpha: options.temporalAlpha ?? 0.1,
    bounceFill: options.bounceFill ?? 0.35,
    aoRadius: options.aoRadius ?? 0.65,
    aoIntensity: options.aoIntensity ?? 0.75,
    skyColor: options.skyColor,
    skyIntensity: options.skyIntensity,
    frameIndex: 0,
    historyValid: false,
    probeGridW: 1,
    probeGridH: 1,
    probeAtlasH: 2,
    maxAdaptiveProbes: 1,
    maxSpHwrtRays: 128,
  };

  const slots = Object.fromEntries(HISTORY_NAMES.map(([k]) => [k, undefined])) as LumenHistorySlots;
  const scratch: ProbeScratchAtlas = {
    hzbW: 0,
    hzbH: 0,
    gridW: 0,
    gridH: 0,
    atlasH: 0,
    maxAdaptive: 0,
    maxHwrtRays: 0,
    hzb: 0,
    spOct: 0,
    spOctFilt: 0,
    spIrr: 0,
    spOctMip: 0,
    bufs: emptySpBufs(),
  };

  let hasPrevVp = false;
  const uboF32 = new Float32Array(132);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const matScratch = [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  ] as const;
  const prevUnjitteredVp = new Float32Array(16);
  const prevCamPos: [number, number, number] = [0, 0, 0];

  function ensureFrameResources(frame: KernelStandardPipelineFrame): void {
    beginSparseRcFrame(rc.state);
    const { rw, rh } = resolveRenderDims(frame);
    const hw = Math.max(1, (rw + 1) >>> 1);
    const hh = Math.max(1, (rh + 1) >>> 1);
    const hzbW = Math.max(8, hw);
    const hzbH = Math.max(8, hh);
    const gridW = Math.max(1, Math.ceil(rw / SP_TILE_SIZE));
    const gridH = Math.max(1, Math.ceil(rh / SP_TILE_SIZE));
    ensureProbeScratch(assets, name, scratch, hzbW, hzbH, gridW, gridH);
    state.probeGridW = gridW;
    state.probeGridH = gridH;
    state.probeAtlasH = scratch.atlasH;
    state.maxAdaptiveProbes = scratch.maxAdaptive;
    state.maxSpHwrtRays = scratch.maxHwrtRays;

    const dims: Record<HistoryKey, readonly [number, number]> = {
      gi: [rw, rh],
      giGeom: [rw, rh],
      roughSpec: [rw, rh],
      refl: [rw, rh],
      reflMeta: [rw, rh],
      spOctHist: [gridW * SP_OCT_RES, scratch.atlasH * SP_OCT_RES],
      spHdr0: [gridW, gridH],
      shortAo: [hw, hh],
    };
    let allValid = hasPrevVp && state.frameIndex >= 3;
    for (const [k, tag] of HISTORY_NAMES) {
      const [width, height] = dims[k];
      const r = historyPool.acquire(`${name}.${tag}`, {
        width,
        height,
        format: 'rgba16float',
        usage: STORAGE_TEX_USAGE,
      });
      slots[k] = r.ok ? r.value : undefined;
      if (slots[k]?.historyValid !== true) allValid = false;
    }
    state.historyValid = allValid;
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: [
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
    ],
    before: [
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    install(builder, targets) {
      const handlesRes = importLumenHandles(
        builder,
        targets,
        name,
        hdrFormat,
        ensureFrameResources,
        slots,
        scratch,
        rc,
        dummyVelocityTex,
      );
      if (!handlesRes.ok) return handlesRes;
      const h = handlesRes.value;
      if (h === undefined) return ok(undefined);

      let uboOffset = 0;
      let uboLength = 0;
      const ctx: PassCtx = {
        name,
        h,
        shaders,
        rc,
        scratch,
        state,
        getUbo: () => ({ offset: uboOffset, length: uboLength }),
      };

      const p1 = addHzbAndShortAoPasses(builder, ctx, (frame, res) => {
        ensureFrameResources(frame);
        if (scratch.bufs.reflCtrl !== 0) {
          assets.writeBuffer(scratch.bufs.reflCtrl as BufferId, 0, ZERO_U32_4);
        }
        packLumenUniforms(frame, state, prevUnjitteredVp, prevCamPos, matScratch, uboF32);
        packAndUploadSparseRcUniforms(assets, rc, frame.camera.position, state.mode !== 'off');
        const slice = res.writeUniform(uboBytes);
        uboOffset = slice.offset;
        uboLength = slice.length;
      });
      if (!p1.ok) return p1;

      const pRc = addSparseRcGraphPasses(builder, {
        name,
        rc,
        h: h.rc,
        depthView: h.depthView,
        gbufNormal: h.gbufNormal,
        linearSampler: shaders.linearSampler,
        getLumenUbo: ctx.getUbo,
        getProbeGrid: () => ({ w: state.probeGridW, h: state.probeGridH }),
      });
      if (!pRc.ok) return pRc;

      const pTr = addScreenProbeTracePasses(builder, ctx);
      if (!pTr.ok) return pTr;

      const pInt = addScreenProbeFilterAndIntegratePasses(builder, ctx);
      if (!pInt.ok) return pInt;

      const pEnd = addReflAndCompositePasses(builder, ctx, (frame) => {
        prevUnjitteredVp.set(frame.camera.unjitteredViewProj ?? frame.camera.viewProj);
        prevCamPos[0] = frame.camera.position[0];
        prevCamPos[1] = frame.camera.position[1];
        prevCamPos[2] = frame.camera.position[2];
        hasPrevVp = true;
        finishSparseRcFrame(rc.state);
        state.frameIndex += 1;
      });
      if (!pEnd.ok) return pEnd;

      targets.setExtra?.('lumenDirectScene', h.srcColor);
      targets.setExtra?.('lumenHzb', h.hist.shortAo.write);
      targets.setExtra?.('lumenGiHistory', h.hist.gi.write);
      targets.setExtra?.('lumenGiGeom', h.hist.giGeom.write);
      targets.setExtra?.('lumenReflHistory', h.reflFilt);
      targets.setExtra?.('lumenRoughSpec', h.hist.roughSpec.write);
      targets.setExtra?.('lumenSpOct', h.hist.spOctHist.write);
      targets.setExtra?.('lumenRcSh', h.rc.finalIrr);
      targets.setExtra?.('lumenRcOct', h.rc.finalRad);
      targets.setExtra?.('lumenRcOcc', h.rc.occ);
      targets.setExtraBuffer?.('lumenRcParams', h.rc.ubo, () => rc.buffers.ubo);
      targets.setExtraBuffer?.('lumenRcIndir', h.rc.indirCurr, () => getSparseRcCurrIndirId(rc));
      targets.setExtraBuffer?.('lumenRcMeta', h.rc.meta, () => rc.buffers.meta);
      targets.setCurrentColor?.(h.outColor);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    setParams(params: LumenHwrtRuntimeParams): void {
      applyLumenRuntimeParams(state, params);
    },
    resetHistory(): void {
      hasPrevVp = false;
      state.frameIndex = 0;
      state.historyValid = false;
      resetSparseRcState(rc.state);
      for (const [, tag] of HISTORY_NAMES) historyPool.invalidate(`${name}.${tag}`);
    },
    getRcStatsBufferId(): BufferId {
      return rc.buffers.stats;
    },
    dispose(): void {
      destroyLumenShaders(assets, shaders);
      destroySparseRcResources(assets, rc);
      assets.destroyTexture(dummyVelocityTex);
      destroyProbeScratch(assets, scratch);
      for (const [, tag] of HISTORY_NAMES) historyPool.release(`${name}.${tag}`);
    },
  });
}
