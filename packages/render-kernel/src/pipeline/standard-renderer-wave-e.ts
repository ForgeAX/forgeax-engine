import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Wave E Tier-1 standard material program synthesis, WGSL capability stripping,
// and material rebuild diffing helpers for KernelStandardSceneRenderer.

import { DIRECT_DFG_LUT_SIZE, directDfgLutBytes } from '@forgeax/engine-shader';
import type { KernelSamplerDesc } from '../contract.js';
import type { KernelError, Result } from '../errors.js';
import type { MaterialId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  kernelWgslInlineSsrHelper,
} from './shared-shaders.js';
import {
  buildStandardMaterial4BglWgsl,
  buildStandardMaterialCompanionPrograms,
  collectExtendedMapSlotsFromMaterialInput,
  deriveStandardMaterialProgramKey,
  packWaveETier1MaterialParams,
  resolveMaterialGroup1Plan,
  resolveWaveETier1CustomBindings,
} from './standard-material-shader.js';
import { MATERIAL_UBO_FLOATS, needsForwardInDeferred } from './standard-renderer-helpers.js';
import {
  type CachedMaterialRecord,
  customBindingsEqual,
  lookupOptionalTexture,
  resolveDeferredTemporalTargetFormat,
  type StandardResources,
} from './standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialInput,
  KernelStandardTextureInput,
} from './types.js';

const POINT_SHADOW_STUB_WGSL = PIPELINE_WGSL_ASSETS['standard_renderer_wave_e/001'];

export function stripUnsupportedPointShadowCubeArrayWgsl(code: string): string {
  if (!code.includes('texture_depth_cube_array')) return code;
  return code
    .replace(
      /@group\(2\)\s*@binding\(23\)\s*var\s+t_shadow_point\s*:\s*texture_depth_cube_array\s*;/g,
      '',
    )
    .replace(
      /fn\s+sample_shadow_cube_vogel[\s\S]*?fn\s+sample_point_shadow_pcf[\s\S]*?\n\}/,
      POINT_SHADOW_STUB_WGSL,
    );
}

const INLINE_SSR_FULL_WGSL = kernelWgslInlineSsrHelper('s_env_cube');
const SSR_LINEAR_DEPTH_ONLY_WGSL = PIPELINE_WGSL_ASSETS['standard_renderer_wave_e/002'];

export function stripUnsupportedForwardExtrasWgsl(code: string): string {
  if (
    !code.includes('t_ssr_history') &&
    !code.includes('u_reflection_probes') &&
    !code.includes('t_reflection_probes') &&
    !code.includes('t_hzb') &&
    !code.includes('t_ssao_mask')
  ) {
    return code;
  }
  let next = code;
  if (next.includes(KERNEL_REFLECTION_PROBE_ARRAY_WGSL)) {
    next = next.replace(
      KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
      KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
    );
  }
  if (next.includes(INLINE_SSR_FULL_WGSL)) {
    next = next.replace(INLINE_SSR_FULL_WGSL, SSR_LINEAR_DEPTH_ONLY_WGSL);
  }
  next = next
    .replace(/@group\(2\)\s*@binding\(17\)\s*var\s+t_hzb\s*:[^;]+;\n?/g, '')
    .replace(/@group\(2\)\s*@binding\(18\)\s*var\s+t_ssr_history\s*:[^;]+;\n?/g, '')
    .replace(/@group\(2\)\s*@binding\(19\)\s*var\s+t_ssao_mask\s*:[^;]+;\n?/g, '')
    .replace(
      /if\s*\(u_view\.ssr_proj_meta\.w\s*>\s*0\.5\s*&&\s*!is_transparent\)\s*\{[\s\S]*?ao\s*=\s*ao\s*\*\s*textureLoad\(t_ssao_mask,[^;]+;\s*\}/g,
      '',
    )
    .replace(
      /var\s+ssr_hit\s*=\s*vec4<f32>\(0\.0\);\s*if\s*\(u_view\.ssr_params\.x\s*>\s*0\.5[\s\S]*?ssr_hit\s*=\s*vec4<f32>\(raw_ssr\.rgb,\s*clamp\(raw_ssr\.a,\s*0\.0,\s*1\.0\)\s*\*\s*u_view\.ssr_params\.x\);\s*\}/g,
      'let ssr_hit = vec4<f32>(0.0);',
    );
  return next;
}

export function supportsSplitUpload(
  supportsScene4Bgl: boolean,
  supportsSplitStreams?: boolean,
): boolean {
  return supportsScene4Bgl && supportsSplitStreams === true;
}

function clampExtendedMapsForSplitSupport(
  extMaps: KernelStandardMaterialInput['extendedMaps'],
  splitStreams: boolean,
): KernelStandardMaterialInput['extendedMaps'] {
  if (splitStreams || extMaps === undefined) return extMaps;
  const entries = Object.entries(extMaps).map(([k, v]) => [
    k,
    v !== undefined && (v.uvChannel ?? 0) > 0 ? { ...v, uvChannel: 0 } : v,
  ]);
  return Object.fromEntries(entries) as KernelStandardMaterialInput['extendedMaps'];
}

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
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError>;
}

function needsSplitStreamVertexColorShader(
  input: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  return (
    splitStreams &&
    (input.tangentFrame32 === true ||
      (input.vertexColors === true &&
        input.skinned !== true &&
        input.interleavedVertexColors !== true))
  );
}

function hasIdentityExtendedSlotTransform(
  slot: NonNullable<KernelStandardMaterialInput['extendedMaps']>['alphaTexture'],
): boolean {
  if (slot === undefined) return true;
  if (slot.offset !== undefined && (slot.offset[0] !== 0 || slot.offset[1] !== 0)) return false;
  if (slot.scale !== undefined && (slot.scale[0] !== 1 || slot.scale[1] !== 1)) return false;
  if ((slot.rotation ?? 0) !== 0) return false;
  return slot.scroll === undefined || (slot.scroll[0] === 0 && slot.scroll[1] === 0);
}

function isDefaultFiveSlotCompatibleBinding(
  slot: NonNullable<KernelStandardMaterialInput['extendedMaps']>['alphaTexture'],
): boolean {
  if (slot === undefined) return true;
  if ((slot.uvChannel ?? 0) !== 0 || slot.flipY === true) return false;
  if (slot.sampler !== undefined || slot.samplerId !== undefined) return false;
  if (slot.samplerKey !== undefined && slot.samplerKey !== 'sampler:default-aniso4') return false;
  return hasIdentityExtendedSlotTransform(slot);
}

function canAliasSingleAlphaSlotToLegacyFiveSlot(input: KernelStandardMaterialInput): boolean {
  if (input.occlusionTextureKey !== undefined || needsForwardInDeferred(input)) return false;
  return isDefaultFiveSlotCompatibleBinding(input.extendedMaps?.alphaTexture);
}

function hasWaveETier1SamplingFlags(
  input: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  return (
    Boolean(input.triplanar) ||
    Boolean(input.parallax) ||
    input.normalMapSpace === 'object' ||
    input.directMultiscattering === 'lut' ||
    input.directMultiscatteringLut === true ||
    input.environmentBrdfApprox === false ||
    needsSplitStreamVertexColorShader(input, splitStreams) ||
    (input.clippingPlanes?.length ?? 0) > 0 ||
    (input.iridescence ?? 0) > 0 ||
    (input.diffuseTransmission ?? 0) > 0
  );
}

function hasWaveEAlphaOrClipDiscard(raw: KernelStandardMaterialInput): boolean {
  return (
    (raw.alphaCutoff ?? 0) > 0 ||
    raw.alphaMode === 'mask' ||
    raw.alphaHash === true ||
    raw.alphaToCoverage === true ||
    (raw.clippingPlanes?.length ?? 0) > 0
  );
}

function needsWaveECustomDepthOrShadow(
  raw: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  if (splitStreams && raw.tangentFrame32 === true) return true;
  if (hasWaveEAlphaOrClipDiscard(raw)) return true;
  const hasVertexDisp =
    (raw.displacementMode ?? 0) === 0 &&
    (raw.displacementTextureKey !== undefined ||
      raw.extendedMaps?.displacementTexture !== undefined);
  if (hasVertexDisp) return true;
  const wgsl = raw.surfaceModuleWgsl;
  return (
    wgsl !== undefined &&
    wgsl.length > 0 &&
    (/\bfn\s+deform_vertex\s*\(/.test(wgsl) || /alphaClipThreshold|\bdiscard\b/.test(wgsl))
  );
}

function isZeroScaleParallaxInput(input: KernelStandardMaterialInput): boolean {
  if (input.displacementMode !== 1) return false;
  if (input.parallax === true) return false;
  const p = typeof input.parallax === 'object' ? input.parallax : undefined;
  const sc = p?.scale ?? input.displacementScale ?? 0;
  const bi = p?.bias ?? input.displacementBias ?? 0;
  return Math.abs(sc) <= 1e-8 && Math.abs(bi) <= 1e-8;
}

function collectActiveWaveEExtendedSlots(input: KernelStandardMaterialInput) {
  const rawSlots = collectExtendedMapSlotsFromMaterialInput(input);
  const suppressDisp = isZeroScaleParallaxInput(input);
  const suppressBump = input.normalTextureKey !== undefined;
  if (!suppressDisp && !suppressBump) return rawSlots;
  return rawSlots.filter(
    (s) => (!suppressDisp || s !== 'displacementTexture') && (!suppressBump || s !== 'bumpTexture'),
  );
}

function shouldSynthesizeWaveETier1(
  supportsScene4Bgl: boolean,
  splitStreams: boolean,
  input: KernelStandardMaterialInput,
): boolean {
  if (!supportsScene4Bgl || input.customShaderKey !== undefined || input.unlit === true) {
    return false;
  }
  if ((input.surfaceModuleWgsl?.length ?? 0) > 0) return true;
  const sm = input.shadingModel;
  if (sm !== undefined && sm !== 'default-lit' && sm !== 'standard' && sm !== 'unlit') {
    return true;
  }
  if (hasWaveETier1SamplingFlags(input, splitStreams)) return true;
  const extSlots = collectActiveWaveEExtendedSlots(input);
  if (extSlots.length === 0) return false;
  if (extSlots.length === 1) {
    if (extSlots[0] === 'bumpTexture' && input.normalTextureKey === undefined) return false;
    if (extSlots[0] === 'alphaTexture' && canAliasSingleAlphaSlotToLegacyFiveSlot(input)) {
      return false;
    }
  }
  return true;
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
  forwardOnlyInDef: boolean,
  needDepthAndShadow: boolean,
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
    const r = host.registerCustomShader(skey, prog.wgsl, passOptions(prog, extraOpts));
    return r.ok ? skey : undefined;
  };
  const fwd = regPass('fwd', programs.get('forward')) ?? '__wave_e_fwd_fallback';
  // The G-buffer pass also writes the scene-temporal target when a consumer such as screen-space
  // reflections asks for it. Each deferred program then needs a variant with that output. It is
  // built when such a pass first draws the program, so other scenes never pay for it.
  const temporalFormat = resolveDeferredTemporalTargetFormat(host.hdrFormat);
  const regDeferred = (
    suffix: string,
    pass: 'deferred-gbuffer-full' | 'deferred-gbuffer-compact',
    colorFormats: readonly GPUTextureFormat[],
  ): string | undefined =>
    forwardOnlyInDef
      ? undefined
      : regPass(suffix, programs.get(pass), {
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
  const pre = needDepthAndShadow
    ? regPass('pre', programs.get('depth-prepass'), {
        colorFormats: [],
        prewarmDepthOnly: prewarmInterleavedDepth,
      })
    : undefined;
  const shd = needDepthAndShadow
    ? regPass('shd', programs.get('shadow-caster'), {
        colorFormats: [],
        prewarmDepthOnly: prewarmInterleavedDepth,
      })
    : undefined;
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
  const forwardOnlyInDef = needsForwardInDeferred({
    ...raw,
    customShaderKey: undefined,
    customDeferredGbufferShaderKey: undefined,
  });
  return {
    ...raw,
    customShaderKey: activeBundle.fwd,
    ...(!forwardOnlyInDef && activeBundle.gbuf !== undefined
      ? { customDeferredGbufferShaderKey: activeBundle.gbuf }
      : {}),
    ...(!forwardOnlyInDef && activeBundle.gbufSss !== undefined
      ? { __fullSssDeferredShaderKey: activeBundle.gbufSss }
      : {}),
    ...(!forwardOnlyInDef && activeBundle.cgbuf !== undefined
      ? { __compactDeferredShaderKey: activeBundle.cgbuf }
      : {}),
    ...(activeBundle.fss !== undefined ? { customScreenShadowShaderKey: activeBundle.fss } : {}),
    ...(activeBundle.pre !== undefined ? { customDepthPrepassShaderKey: activeBundle.pre } : {}),
    ...(activeBundle.shd !== undefined ? { customShadowShaderKey: activeBundle.shd } : {}),
    customBindings,
    extraParams,
  } as KernelStandardMaterialInput;
}

function aliasLegacyFiveSlotMaterialInput(
  raw: KernelStandardMaterialInput,
): KernelStandardMaterialInput {
  const bumpKey = raw.bumpTextureKey ?? raw.extendedMaps?.bumpTexture?.textureKey;
  const useBumpOnNormal = raw.normalTextureKey === undefined && bumpKey !== undefined;
  const alphaKey = raw.alphaTextureKey ?? raw.extendedMaps?.alphaTexture?.textureKey;
  const useAlphaOnOcc = raw.occlusionTextureKey === undefined && alphaKey !== undefined;
  const clearStaleAlphaFlag =
    raw.occlusionTextureKey !== undefined &&
    raw.hasAlphaTexture === true &&
    raw.occlusionTextureKey !== alphaKey;
  if (!useBumpOnNormal && !useAlphaOnOcc && !clearStaleAlphaFlag) return raw;
  return {
    ...raw,
    ...(useBumpOnNormal
      ? { bumpTextureKey: bumpKey, normalTextureKey: bumpKey, hasBumpMap: true }
      : {}),
    ...(useAlphaOnOcc
      ? {
          alphaTextureKey: alphaKey,
          occlusionTextureKey: alphaKey,
          hasAlphaTexture: true,
          alphaTextureChannel: raw.alphaTextureChannel ?? 3,
        }
      : clearStaleAlphaFlag
        ? { hasAlphaTexture: false }
        : {}),
  };
}

function usesWaveESplitVertexColors(
  raw: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  return (
    splitStreams &&
    raw.vertexColors === true &&
    raw.interleavedVertexColors !== true &&
    (raw.skinned !== true || raw.tangentFrame32 === true)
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
  let rawExtMaps = raw.extendedMaps;
  if (isZeroScaleParallaxInput(raw) && rawExtMaps?.displacementTexture !== undefined) {
    const { displacementTexture: _disp, ...rest } = rawExtMaps;
    rawExtMaps = rest;
  }
  if (raw.normalTextureKey !== undefined && rawExtMaps?.bumpTexture !== undefined) {
    const { bumpTexture: _bump, ...rest } = rawExtMaps;
    rawExtMaps = rest;
  }
  const extMaps = clampExtendedMapsForSplitSupport(rawExtMaps, splitStreams);
  const buildIn = {
    shadingModel: raw.shadingModel,
    extendedMapSlots: collectActiveWaveEExtendedSlots(raw),
    extendedMaps: extMaps,
    standardReusesOcclusionFromMR: raw.standardReusesOcclusionFromMR,
    displacementMode: raw.displacementMode,
    directMultiscattering: raw.directMultiscattering,
    directMultiscatteringLut: raw.directMultiscatteringLut,
    environmentBrdfApprox: raw.environmentBrdfApprox,
    hasLocalClippingPlanes: (raw.clippingPlanes?.length ?? 0) > 0,
    localClipPlaneCount: raw.clippingPlanes?.length,
    alphaMode: raw.alphaMode,
    alphaHash: raw.alphaHash,
    alphaToCoverage: raw.alphaToCoverage,
    transparent: raw.transparent,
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
  const forwardOnlyInDef = needsForwardInDeferred({
    ...raw,
    customShaderKey: undefined,
    customDeferredGbufferShaderKey: undefined,
  });
  const needDepthAndShadow = needsWaveECustomDepthOrShadow(raw, splitStreams);
  const sig = JSON.stringify([
    key,
    raw.surfaceModuleWgsl ?? '',
    forwardOnlyInDef ? 1 : 0,
    needDepthAndShadow ? 1 : 0,
  ]);
  const activeBundle = ensureWaveEShaderBundle(
    host,
    state,
    sig,
    buildIn,
    forwardOnlyInDef,
    needDepthAndShadow,
  );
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

export function resolveCustomBindingTexIds(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  bindings: KernelStandardMaterialInput['customBindings'],
): readonly (TextureId | undefined)[] | undefined {
  if (bindings === undefined || bindings.length === 0) return undefined;
  return bindings.map((b) =>
    b.kind === 'texture' && b.textureKey !== undefined ? textures.get(b.textureKey) : undefined,
  );
}

function materialBindingsChanged(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  existing: CachedMaterialRecord,
  input: KernelStandardMaterialInput,
): boolean {
  if (
    lookupOptionalTexture(textures, input.baseColorTextureKey) !== existing.baseColorTexId ||
    lookupOptionalTexture(textures, input.normalTextureKey) !== existing.normalTexId ||
    lookupOptionalTexture(textures, input.metallicRoughnessTextureKey) !==
      existing.metallicRoughnessTexId ||
    lookupOptionalTexture(textures, input.emissiveTextureKey) !== existing.emissiveTexId ||
    lookupOptionalTexture(textures, input.occlusionTextureKey) !== existing.occlusionTexId
  ) {
    return true;
  }
  const nextSampler = input.samplerKey === undefined ? undefined : samplers.get(input.samplerKey);
  if (nextSampler !== existing.samplerId) return true;
  const prevCustom = existing.customBindingTexIds;
  const bindings = input.customBindings;
  if ((bindings?.length ?? 0) !== (prevCustom?.length ?? 0)) return true;
  if (bindings !== undefined && prevCustom !== undefined) {
    for (let i = 0; i < bindings.length; i++) {
      const b = bindings[i];
      if (b === undefined) continue;
      const nextId =
        b.kind === 'texture' && b.textureKey !== undefined ? textures.get(b.textureKey) : undefined;
      if (nextId !== prevCustom[i]) return true;
    }
  }
  return false;
}

function materialShaderOrAlphaChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    prev.customShaderKey !== next.customShaderKey ||
    prev.preserveFragmentDiscard !== next.preserveFragmentDiscard ||
    prev.customShadowShaderKey !== next.customShadowShaderKey ||
    prev.customGBufferShaderKey !== next.customGBufferShaderKey ||
    prev.customDeferredGbufferShaderKey !== next.customDeferredGbufferShaderKey ||
    prev.alphaMode !== next.alphaMode ||
    prev.alphaHash !== next.alphaHash ||
    (prev.alphaCutoff ?? 0) > 0 !== (next.alphaCutoff ?? 0) > 0 ||
    prev.alphaToCoverage !== next.alphaToCoverage ||
    prev.transparent !== next.transparent ||
    prev.additive !== next.additive ||
    prev.blendMode !== next.blendMode ||
    prev.premultipliedAlpha !== next.premultipliedAlpha ||
    prev.noBlending !== next.noBlending ||
    (prev.clippingPlanes?.length ?? 0) > 0 !== (next.clippingPlanes?.length ?? 0) > 0 ||
    needsForwardInDeferred(prev) !== needsForwardInDeferred(next)
  );
}

function materialQueueOrFogChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    (prev.fog === false) !== (next.fog === false) ||
    prev.queue !== next.queue ||
    (prev.primitiveTopology ?? 'triangle-list') !== (next.primitiveTopology ?? 'triangle-list')
  );
}

function materialDepthOrRasterChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    prev.depthWrite !== next.depthWrite ||
    prev.depthTest !== next.depthTest ||
    prev.depthCompare !== next.depthCompare ||
    prev.depthBias !== next.depthBias ||
    prev.depthBiasSlopeScale !== next.depthBiasSlopeScale ||
    prev.depthBiasClamp !== next.depthBiasClamp ||
    prev.cullMode !== next.cullMode ||
    prev.frontFace !== next.frontFace ||
    prev.mirroredFrontFace !== next.mirroredFrontFace ||
    prev.doubleSided !== next.doubleSided
  );
}

export function materialRequiresRebuild(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  existing: CachedMaterialRecord,
  input: KernelStandardMaterialInput,
  params: Float32Array,
): boolean {
  return (
    materialShaderOrAlphaChanged(existing.input, input) ||
    materialQueueOrFogChanged(existing.input, input) ||
    materialDepthOrRasterChanged(existing.input, input) ||
    existing.params.length !== params.length ||
    !customBindingsEqual(existing.input.customBindings, input.customBindings) ||
    materialBindingsChanged(textures, samplers, existing, input)
  );
}

export type { MaterialId };
