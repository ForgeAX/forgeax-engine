import type { SceneShaderSource } from '../kernel/forward-pass-variant.js';
// Wave E Tier-1 standard material program synthesis, WGSL capability stripping,
// and material rebuild diffing helpers for KernelStandardSceneRenderer.

import { DIRECT_DFG_LUT_SIZE, directDfgLutBytes } from '../direct-dfg-lut-data.js';
import {
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
} from '../kernel/core-pipeline-wgsl.js';
import type { KernelSamplerDesc } from './kernel-interfaces.js';
import type {
  KernelError,
  MaterialId,
  Result,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from './kernel-primitives.js';
import {
  aliasLegacyFiveSlotMaterialInput,
  collectActiveWaveEExtendedSlots,
  materialRequiresRebuild,
  needsWaveECustomDepthOrShadow,
  resolveCustomBindingTexIds,
  resolveWaveEFwdExtraOpts,
  shouldSynthesizeWaveETier1,
  supportsSplitUpload,
  usesWaveESplitVertexColors,
  waveEMaterialTextureInputs,
} from './material-input-primitives.js';
import {
  buildStandardMaterial4BglWgsl,
  buildStandardMaterialCompanionPrograms,
  deriveStandardMaterialProgramKey,
  packWaveETier1MaterialParams,
  resolveMaterialGroup1Plan,
  resolveWaveETier1CustomBindings,
} from './standard-material-shader.js';
import { MATERIAL_UBO_FLOATS } from './standard-renderer-helpers.js';
import {
  resolveDeferredTemporalTargetFormat,
  type StandardResources,
} from './standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialInput,
  KernelStandardTextureInput,
} from './types.js';

export {
  collectActiveWaveEExtendedSlots,
  materialRequiresRebuild,
  resolveCustomBindingTexIds,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
  supportsSplitUpload,
};

export interface WaveEShaderBundle {
  readonly fwd: string;
  readonly gbuf?: string;
  readonly gbufSss?: string;
  readonly cgbuf?: string;
  readonly fss?: string;
  readonly pre?: string;
  readonly shd?: string;
}

export interface WaveERendererState {
  directDfgTexId: TextureId | undefined;
  readonly samplerIds: Map<string, SamplerId>;
  readonly shaderBundles: Map<string, WaveEShaderBundle>;
}

export function createWaveERendererState(): WaveERendererState {
  return {
    directDfgTexId: undefined,
    samplerIds: new Map(),
    shaderBundles: new Map(),
  };
}

export function resetWaveERendererState(state: WaveERendererState): void {
  state.directDfgTexId = undefined;
  state.samplerIds.clear();
  state.shaderBundles.clear();
}

export interface WaveERendererHost {
  readonly supportsScene4Bgl: boolean;
  readonly supportsSplitVertexStreams?: boolean | undefined;
  readonly supportsForwardExtras: boolean;
  readonly supportsCubeArrayDepth: boolean;
  readonly float16Filterable: boolean;
  readonly hdrFormat: GPUTextureFormat;
  readonly resources: StandardResources;
  ensureTexture(input: KernelStandardTextureInput): Result<TextureId, KernelError>;
  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<SamplerId, KernelError>;
  registerCustomShader(
    key: KernelResourceKey,
    code: SceneShaderSource,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError>;
  markSynthesizedStandardShadow?(key: KernelResourceKey): void;
}

const DIRECT_DFG_LUT_SLOT = 'wave-e:direct-dfg-lut';

function ensureWaveEDirectDfgTexture(
  host: WaveERendererHost,
  state: WaveERendererState,
): TextureId {
  if (state.directDfgTexId !== undefined) return state.directDfgTexId;
  const res = host.ensureTexture({
    key: DIRECT_DFG_LUT_SLOT,
    width: DIRECT_DFG_LUT_SIZE,
    height: DIRECT_DFG_LUT_SIZE,
    format: 'rg16float',
    data: directDfgLutBytes(),
    label: 'wave-e.direct-dfg-lut',
  });
  const id = res.ok ? res.value : host.resources.defaultLutTexture;
  state.directDfgTexId = id;
  return id;
}

function ensureWaveESamplerIds(
  host: WaveERendererHost,
  state: WaveERendererState,
  descs: ReturnType<typeof resolveMaterialGroup1Plan>['uniqueSamplers'],
): SamplerId[] {
  return descs.map((desc) => {
    const sk = JSON.stringify(desc);
    const cachedSmp = state.samplerIds.get(sk);
    if (cachedSmp !== undefined) return cachedSmp;
    const smpKey = `__wave_e_smp_${state.samplerIds.size + 1}`;
    const created = host.ensureSampler(smpKey, desc);
    const id = created.ok ? created.value : host.resources.defaultMaterialSampler;
    state.samplerIds.set(sk, id);
    return id;
  });
}

function ensureWaveEShaderBundle(
  host: WaveERendererHost,
  state: WaveERendererState,
  sig: string,
  buildIn: Parameters<typeof buildStandardMaterialCompanionPrograms>[0],
  bundleOpts: {
    readonly needDepthPrepass: boolean;
    readonly needCustomShadow: boolean;
    readonly standardShadowFastPath: boolean;
    readonly shadowCullMode: KernelStandardMaterialInput['shadowCullMode'];
    readonly fwdExtraOpts?: Partial<KernelStandardCustomShaderOptions> | undefined;
  },
): WaveEShaderBundle {
  const existing = state.shaderBundles.get(sig);
  if (existing !== undefined) return existing;
  const idx = state.shaderBundles.size + 1;
  const programs = buildStandardMaterialCompanionPrograms(buildIn);
  const passKey = (suffix: string) => `__wave_e_${suffix}_${idx}`;
  const passOptions = (
    prog: NonNullable<ReturnType<typeof programs.get>>,
    extraOpts?: Partial<KernelStandardCustomShaderOptions>,
  ): KernelStandardCustomShaderOptions => ({
    vertexEntryPoint: prog.vertexEntryPoint,
    fragmentEntryPoint: prog.fragmentEntryPoint,
    layoutFamilyId: prog.layoutFamilyId,
    customMaterialLayout: prog.kernelCustomMaterialLayout,
    vertexBufferLayouts: prog.vertexBufferLayouts,
    skinned: prog.programKey.skinned,
    ...extraOpts,
  });
  const regPass = (
    suffix: string,
    prog: ReturnType<typeof programs.get>,
    extraOpts?: Partial<KernelStandardCustomShaderOptions>,
  ): string | undefined => {
    if (prog === undefined) return undefined;
    const skey = passKey(suffix);
    const r = host.registerCustomShader(skey, prog.source, passOptions(prog, extraOpts));
    return r.ok ? skey : undefined;
  };
  const fwd =
    regPass('fwd', programs.get('forward'), bundleOpts.fwdExtraOpts) ?? '__wave_e_fwd_fallback';
  const temporalFormat = resolveDeferredTemporalTargetFormat(host.hdrFormat);
  const regDeferred = (
    suffix: string,
    pass: 'deferred-gbuffer-full' | 'deferred-gbuffer-compact',
    colorFormats: readonly GPUTextureFormat[],
  ): string | undefined => {
    const program = programs.get(pass);
    if (program === undefined) return undefined;
    return regPass(suffix, program, {
      colorFormats,
      lazy: true,
      temporalVariant: {
        key: passKey(`${suffix}_temporal`),
        build: () => {
          const prog = buildStandardMaterial4BglWgsl({ ...buildIn, withTemporal: true, pass });
          return {
            code: prog.wgsl,
            options: passOptions(prog, { colorFormats: [...colorFormats, temporalFormat] }),
          };
        },
      },
    });
  };
  const gbuf = regDeferred('gbuf', 'deferred-gbuffer-full', [
    host.hdrFormat,
    'rg32uint',
    'r32uint',
    'r32uint',
    'r32uint',
    'rg32uint',
  ]);
  const gbufSss = regDeferred('gbuf_sss', 'deferred-gbuffer-full', [
    host.hdrFormat,
    'rg32uint',
    'r32uint',
    'r32uint',
    'rg32uint',
    'rg32uint',
  ]);
  const cgbuf = regDeferred('cgbuf', 'deferred-gbuffer-compact', [
    host.hdrFormat,
    'r32uint',
    'r32uint',
    'r32uint',
    'r32uint',
  ]);
  const fss = regPass('fss', programs.get('forward-screen-shadow'), { lazy: true });
  const prewarmInterleavedDepth = !buildIn.tangentFrame32;
  const pre = bundleOpts.needDepthPrepass
    ? regPass('pre', programs.get('depth-prepass'), {
        colorFormats: [],
        lazy: true,
        prewarmDepthOnly: prewarmInterleavedDepth,
      })
    : undefined;
  const shadowProg = bundleOpts.needCustomShadow
    ? (programs.get('shadow-caster') ??
      buildStandardMaterial4BglWgsl({ ...buildIn, pass: 'shadow-caster' }))
    : undefined;
  const shd = regPass('shd', shadowProg, {
    colorFormats: [],
    lazy: true,
    prewarmDepthOnly: prewarmInterleavedDepth,
    ...(bundleOpts.shadowCullMode !== undefined ? { cullMode: bundleOpts.shadowCullMode } : {}),
  });
  if (shd !== undefined && bundleOpts.standardShadowFastPath) {
    host.markSynthesizedStandardShadow?.(shd);
  }
  const nextBundle: WaveEShaderBundle = {
    fwd,
    ...(gbuf !== undefined ? { gbuf } : {}),
    ...(gbufSss !== undefined ? { gbufSss } : {}),
    ...(cgbuf !== undefined ? { cgbuf } : {}),
    ...(fss !== undefined ? { fss } : {}),
    ...(pre !== undefined ? { pre } : {}),
    ...(shd !== undefined ? { shd } : {}),
  };
  state.shaderBundles.set(sig, nextBundle);
  return nextBundle;
}

function attachWaveEShaderBundle(
  raw: KernelStandardMaterialInput,
  activeBundle: WaveEShaderBundle,
  customBindings: ReturnType<typeof resolveWaveETier1CustomBindings>,
  extraParams: Float32Array,
): KernelStandardMaterialInput {
  return {
    ...raw,
    customShaderKey: activeBundle.fwd,
    sceneSunReceiver: true,
    ...(activeBundle.gbuf !== undefined
      ? { customDeferredGbufferShaderKey: activeBundle.gbuf }
      : {}),
    ...(activeBundle.gbufSss !== undefined
      ? { __fullSssDeferredShaderKey: activeBundle.gbufSss }
      : {}),
    ...(raw.forwardOnlyInDeferred !== true && activeBundle.cgbuf !== undefined
      ? { compactDeferredShaderKey: activeBundle.cgbuf }
      : {}),
    ...(activeBundle.fss !== undefined ? { customScreenShadowShaderKey: activeBundle.fss } : {}),
    ...(activeBundle.pre !== undefined ? { customDepthPrepassShaderKey: activeBundle.pre } : {}),
    ...(activeBundle.shd !== undefined ? { customShadowShaderKey: activeBundle.shd } : {}),
    customBindings,
    extraParams,
  } as KernelStandardMaterialInput;
}

function isWaveEStandardShadowFastPath(raw: KernelStandardMaterialInput): boolean {
  return (
    raw.surfaceModuleWgsl === undefined &&
    raw.displacementTextureKey === undefined &&
    raw.alphaTextureKey === undefined &&
    raw.alphaHash !== true &&
    raw.clipShadows !== true
  );
}

export function prepareWaveEMaterialInput(
  host: WaveERendererHost,
  state: WaveERendererState,
  raw: KernelStandardMaterialInput,
): KernelStandardMaterialInput {
  const splitStreams = supportsSplitUpload(host.supportsScene4Bgl, host.supportsSplitVertexStreams);
  if (!shouldSynthesizeWaveETier1(host.supportsScene4Bgl, splitStreams, raw)) {
    return aliasLegacyFiveSlotMaterialInput(raw);
  }
  const buildIn = {
    shadingModel: raw.unlit === true ? 'unlit' : raw.shadingModel,
    forwardOnlyInDeferred: raw.forwardOnlyInDeferred,
    flatShading: raw.flatShading === true,
    twoSidedNormalFlip: raw.twoSidedNormalFlip,
    specularAa: raw.specularAa,
    mobileBrdf: raw.mobileBrdf,
    ...waveEMaterialTextureInputs(raw, splitStreams),
    displacementMode: raw.displacementMode,
    directMultiscattering: raw.directMultiscattering,
    directMultiscatteringLut: raw.directMultiscatteringLut,
    environmentBrdfApprox: raw.environmentBrdfApprox,
    hasLocalClippingPlanes: (raw.clippingPlanes?.length ?? 0) > 0,
    localClipPlaneCount: raw.clippingPlanes?.length,
    alphaMode: raw.alphaMode,
    alphaHash: raw.alphaHash,
    alphaToCoverage: raw.alphaToCoverage,
    transparent: raw.transparent === true,
    additive: raw.additive,
    premultipliedAlpha: raw.premultipliedAlpha,
    multiplicativeBlend: raw.multiplicativeBlend,
    thinTranslucentStage: raw.thinTranslucentStage,
    clearcoat: raw.clearcoat,
    clearcoatEnabled: raw.clearcoatEnabled,
    sheen: raw.sheen,
    sheenColor: raw.sheenColor,
    clothWeight: raw.clothWeight,
    anisotropy: raw.anisotropy ?? raw.anisotropyStrength,
    iridescence: raw.iridescence,
    transmission: raw.transmission,
    diffuseTransmission: raw.diffuseTransmission,
    twoSidedFoliage: raw.twoSidedFoliage,
    subsurfaceScatterMask: raw.subsurfaceScatterMask,
    skinned: raw.skinned,
    tangentFrame32: splitStreams && raw.tangentFrame32 === true,
    vertexColors: usesWaveESplitVertexColors(raw, splitStreams),
    triplanar: raw.triplanar,
    parallax: raw.parallax,
    normalMapSpace: raw.normalMapSpace,
    shadowAlphaMode: raw.shadowAlphaMode,
    surfaceModuleWgsl: raw.surfaceModuleWgsl,
    forwardExtras: host.supportsForwardExtras,
    pointShadow: host.supportsCubeArrayDepth,
    ltcManualBilinear: !host.float16Filterable,
  } as const;
  const key = deriveStandardMaterialProgramKey(buildIn);
  const plan = resolveMaterialGroup1Plan(buildIn, key);
  const needDepthPrepass = needsWaveECustomDepthOrShadow(raw, splitStreams);
  const needCustomShadow =
    needDepthPrepass ||
    raw.shadowCullMode !== undefined ||
    raw.customShadowShaderKey !== undefined ||
    raw.shadowAlphaMode === 'texture' ||
    raw.shadowAlphaMode === 'opaque';
  const fwdExtraOpts = resolveWaveEFwdExtraOpts(raw);
  const standardShadowFastPath = isWaveEStandardShadowFastPath(raw);
  const sig = JSON.stringify([
    key,
    raw.surfaceModuleWgsl ?? '',
    buildIn.forwardOnlyInDeferred ? 1 : 0,
    needDepthPrepass ? 1 : 0,
    needCustomShadow ? 1 : 0,
    standardShadowFastPath ? 1 : 0,
    raw.shadowAlphaMode ?? '',
    raw.shadowCullMode ?? '',
    fwdExtraOpts ?? null,
  ]);
  const activeBundle = ensureWaveEShaderBundle(host, state, sig, buildIn, {
    needDepthPrepass,
    needCustomShadow,
    standardShadowFastPath,
    shadowCullMode: raw.shadowCullMode,
    fwdExtraOpts,
  });
  const smpIds = ensureWaveESamplerIds(host, state, plan.uniqueSamplers);
  const hasDirectDfg = raw.directMultiscattering === 'lut' || raw.directMultiscatteringLut === true;
  const customBindings = resolveWaveETier1CustomBindings(
    raw,
    plan,
    {
      defaultWhiteTexture: host.resources.defaultWhiteTexture,
      defaultFlatNormalTexture: host.resources.defaultFlatNormalTexture,
      defaultLutTexture: host.resources.defaultLutTexture,
      directDfgLutTexture: hasDirectDfg ? ensureWaveEDirectDfgTexture(host, state) : undefined,
    },
    host.resources.defaultMaterialSampler,
    smpIds,
  );
  const fullParams = packWaveETier1MaterialParams(raw, plan);
  const extraParams = fullParams.slice(MATERIAL_UBO_FLOATS);
  return attachWaveEShaderBundle(raw, activeBundle, customBindings, extraParams);
}

export interface CustomCardCaptureQueueEntry {
  readonly queue: number;
  readonly shaderKey?: KernelResourceKey | undefined;
  readonly shaderId?: ShaderProgramId | undefined;
}

export function assignCustomCardCaptureQueueEntry(
  list: readonly CustomCardCaptureQueueEntry[],
  existingQueue: number | undefined,
  shaderDesc:
    | ShaderProgramId
    | {
        readonly key: KernelResourceKey;
        readonly compiledShaderId?: ShaderProgramId | undefined;
      },
  allocQueue: () => number | undefined,
): {
  readonly queue: number | undefined;
  readonly list: CustomCardCaptureQueueEntry[];
} {
  const q = existingQueue ?? allocQueue();
  if (q === undefined) return { queue: existingQueue, list: [...list] };
  if (typeof shaderDesc === 'number') {
    if (list.some((e) => e.queue === q && e.shaderKey === undefined && e.shaderId === shaderDesc)) {
      return { queue: q, list: [...list] };
    }
    return {
      queue: q,
      list: [...list.filter((e) => e.queue !== q), { queue: q, shaderId: shaderDesc }],
    };
  }
  const { key, compiledShaderId } = shaderDesc;
  if (list.some((e) => e.queue === q && e.shaderKey === key)) {
    return { queue: q, list: [...list] };
  }
  const entry: CustomCardCaptureQueueEntry = {
    queue: q,
    shaderKey: key,
    ...(compiledShaderId !== undefined && compiledShaderId !== 0
      ? { shaderId: compiledShaderId }
      : {}),
  };
  return {
    queue: q,
    list: [...list.filter((e) => e.queue !== q), entry],
  };
}

export function collectRetiredShaderQueues(
  retired: Set<number>,
  list: readonly CustomCardCaptureQueueEntry[],
  compiledId: ShaderProgramId | undefined,
  key?: KernelResourceKey,
): void {
  for (const entry of list) {
    if (key !== undefined && entry.shaderKey === key) {
      retired.add(entry.queue);
      continue;
    }
    if (
      compiledId !== undefined &&
      entry.shaderKey === undefined &&
      entry.shaderId === compiledId
    ) {
      retired.add(entry.queue);
    }
  }
}

export type { MaterialId };
