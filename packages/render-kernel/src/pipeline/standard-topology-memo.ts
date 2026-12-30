import {
  type ClusterLodPreparedViewPlan,
  encodeFeatureTopologyKey,
  isStandardCameraOrtho,
  isVirtualShadowMapOptionEnabled,
  type KernelStandardCameraInput,
  type KernelStandardFrameInput,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import type { KernelRenderFeature } from '../graph/types.js';
import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';

export interface BuiltStandardTopologyResult {
  readonly topology: KernelStandardGraphTopology;
  readonly topoKey: string;
  readonly featureKey: string;
}

export interface StandardTopologyMemoInput {
  readonly input: Omit<KernelStandardFrameInput, 'objects'>;
  readonly width: number;
  readonly height: number;
  readonly materialsRevision?: number | undefined;
  readonly unfoggedOpaqueCount: number;
  readonly hasForwardOnlyDeferredMat: boolean;
  readonly hasFullDeferredContextYMat: boolean;
  readonly hasDeferredGbufferMat: boolean;
  readonly hasSlwDeferredMat?: boolean | undefined;
  readonly slwDeferredQueueCount?: number | undefined;
  readonly hasShadowLight: boolean;
  readonly shadowUseStaticLayer: boolean;
  readonly shadowAtlasWidth: number;
  readonly shadowAtlasHeight: number;
  readonly primaryShadowTileDim: number;
  readonly csmArrayLayers: number;
  readonly spotArrayLayers: number;
  readonly pointCubeArrayLayers: number;
  readonly directTargetOutput: boolean;
  readonly hasExternalOutputTarget: boolean;
  readonly outputColorFormats: readonly GPUTextureFormat[];
  readonly effectiveHasTransparent: boolean;
  readonly hasContactShadow: boolean;
  readonly effectiveOutputFormat: GPUTextureFormat;
  readonly effectiveHeadless: boolean;
  readonly effectiveHdrFormat: GPUTextureFormat;
  readonly forwardScreenShadowFormat: string | undefined;
  readonly forwardScreenShadowNeutral: boolean | undefined;
  readonly forwardScreenRouteInput: string | undefined;
  readonly hasDebugLines: boolean;
  readonly hasUiOverlay: boolean;
  readonly nativeUi?: 'compositor' | 'texture' | undefined;
  readonly hasOpaqueDepthSnapshot: boolean;
  readonly hasOpaqueColorSnapshot: boolean;
  readonly hasPlanarReflectionInline: boolean;
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture: boolean;
  readonly supportsHzbOcclusion: boolean;
  readonly supportsDepth32FloatStencil8: boolean;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
}

function boolBit(value: boolean | undefined, shift: number): number {
  return value ? 1 << shift : 0;
}

function serializeTupleRect(rect: readonly [number, number, number, number] | undefined): string {
  return rect === undefined ? '' : `${rect[0]},${rect[1]},${rect[2]},${rect[3]}`;
}

function hasCameraBarrelDistortion(cam: KernelStandardCameraInput): boolean {
  const legacyStrength = cam.barrelDistortionStrength;
  if (legacyStrength !== undefined && legacyStrength !== 0) return true;
  if (cam.barrelDistortion !== undefined && cam.barrelDistortion.strength !== 0) return true;
  const oeBarrel = cam.outputEffects?.barrelDistortion;
  return oeBarrel !== undefined && oeBarrel.strength !== 0;
}

function serializeCameraCoreFlags(cam: KernelStandardCameraInput): string {
  const flags =
    boolBit(cam.fxaa === true, 0) |
    boolBit(cam.colorLutTextureId !== undefined, 1) |
    boolBit(cam.hasTransmission === true && cam.skipTransparent !== true, 2) |
    boolBit(cam.fogStartsAtMirror === true, 3) |
    boolBit(cam.surfaceMipBias !== undefined, 4) |
    boolBit(cam.lensFlare !== undefined, 5) |
    boolBit(hasCameraBarrelDistortion(cam), 6) |
    boolBit(isStandardCameraOrtho(cam), 7) |
    boolBit((cam.planarPrefilter?.prefilterRoughness ?? 0) > 0, 8) |
    boolBit(cam.skipTemporal === true, 9);
  if (
    cam.clearColorOp === undefined &&
    cam.clearDepthOp === undefined &&
    cam.outputColorSpace === undefined &&
    cam.outputContract === undefined &&
    cam.outputDither === undefined &&
    cam.viewport === undefined &&
    cam.scissor === undefined
  ) {
    return `${cam.sampleCount ?? 1}|${flags}|||||||`;
  }
  return `${cam.sampleCount ?? 1}|${flags}|${cam.clearColorOp ?? ''}|${cam.clearDepthOp ?? ''}|${cam.outputColorSpace ?? ''}|${cam.outputContract ?? ''}|${cam.outputDither ?? ''}|${serializeTupleRect(cam.viewport)}|${serializeTupleRect(cam.scissor)}`;
}

function hasCameraPostEffects(cam: KernelStandardCameraInput): boolean {
  return (
    cam.bloomQuality !== undefined ||
    cam.bloom !== undefined ||
    cam.ao !== undefined ||
    cam.motionBlur !== undefined ||
    cam.outputEffects !== undefined
  );
}

function serializeCameraPostEffects(cam: KernelStandardCameraInput): string {
  if (!hasCameraPostEffects(cam)) return '||||';
  const bloom = cam.bloom;
  const oe = cam.outputEffects;
  const bloomSig =
    bloom === undefined
      ? ''
      : `${bloom.enabled !== false ? 1 : 0}:${bloom.quality ?? ''}:${bloom.gaussianTier ?? ''}:${bloom.threshold ?? ''}`;
  const aoSig = cam.ao === undefined ? '' : cam.ao.enabled !== false ? '1' : '0';
  const mbSig = cam.motionBlur === undefined ? '' : `${cam.motionBlur.sampleCount ?? ''}`;
  const oeFlags =
    oe === undefined
      ? 0
      : boolBit(oe.shadowTint !== undefined, 0) |
        boolBit(oe.straightAlphaOutput === true, 1) |
        boolBit(oe.propagateAlpha === true, 2) |
        boolBit(oe.colorLutStrength !== undefined && oe.colorLutStrength !== 0, 3);
  const oeSig =
    oe === undefined
      ? ''
      : `${oeFlags}:${oe.temperature ?? ''}:${oe.tint ?? ''}:${oe.saturation ?? ''}:${oe.contrast ?? ''}`;
  return `${cam.bloomQuality ?? ''}|${bloomSig}|${aoSig}|${mbSig}|${oeSig}`;
}

function serializeExtraReadbackFormats(
  extraReadbacks: Omit<KernelStandardFrameInput, 'objects'>['extraReadbacks'],
): string {
  if (extraReadbacks === undefined || extraReadbacks.length === 0) return '';
  let out = '';
  for (let i = 0; i < extraReadbacks.length; i++) {
    const fmt = extraReadbacks[i]?.format ?? 'rgba8unorm';
    out = i === 0 ? fmt : `${out},${fmt}`;
  }
  return out;
}

function hasEnvironmentOrOutputOverrides(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): boolean {
  return (
    input.fixedSceneScale === true ||
    input.geometryLane !== undefined ||
    input.forwardScreenRoute !== undefined ||
    input.forwardSsaoScale !== undefined ||
    input.outputContract !== undefined ||
    input.outputDither !== undefined ||
    input.premultipliedAlpha !== undefined ||
    input.outputColorLayer !== undefined ||
    input.outputTextureId !== undefined ||
    input.outputDepthTextureId !== undefined ||
    (input.snapshotCopies !== undefined && input.snapshotCopies.length > 0) ||
    (input.extraReadbacks !== undefined && input.extraReadbacks.length > 0)
  );
}

function serializeEnvironmentAndOutputInput(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): string {
  const scale =
    input.renderScale !== undefined && input.renderScale < 0.999
      ? Math.round(input.renderScale * 100)
      : 100;
  const fogMode = input.fog?.mode ?? '';
  if (!hasEnvironmentOrOutputOverrides(input)) {
    return `${scale}|||1|||||||${fogMode}|0|`;
  }
  const scaleSig = input.fixedSceneScale ? `fixed-${input.renderScale}` : `${scale}`;
  return `${scaleSig}|${input.geometryLane ?? ''}|${input.forwardScreenRoute ?? ''}|${input.forwardSsaoScale ?? 1}|${input.outputContract ?? ''}|${input.outputDither ?? ''}|${input.premultipliedAlpha ?? ''}|${input.outputColorLayer ?? ''}|${input.outputTextureId ?? ''}|${input.outputDepthTextureId ?? ''}|${fogMode}|${input.snapshotCopies?.length ?? 0}|${serializeExtraReadbackFormats(input.extraReadbacks)}`;
}

function serializeBackgroundAndDeferredInput(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): string {
  const dao = input.deferredAo;
  const fao = input.forwardFullDepthSsao;
  const featFlags =
    boolBit(input.skylight?.irradianceOnly === true, 0) |
    boolBit(input.backgroundCubePrefiltered === true, 1) |
    boolBit(input.backgroundRotationRows !== undefined, 2) |
    boolBit(input.deferredSsr?.enabled === true, 3) |
    boolBit(input.forwardInlineSsr?.enabled === true, 4) |
    boolBit(input.forwardFullDepthSsao?.enabled === true, 5) |
    boolBit(input.visibleSurface !== undefined, 6);
  if (
    input.backgroundBlurriness === undefined &&
    input.backgroundCubeMipCount === undefined &&
    input.backgroundIntensity === undefined &&
    dao === undefined &&
    fao === undefined
  ) {
    return `${featFlags}|||||`;
  }
  const daoFlags =
    dao === undefined
      ? 0
      : boolBit(dao.enabled, 0) |
        boolBit(dao.downsample === true, 1) |
        boolBit(dao.spatialFilter !== false, 2) |
        boolBit(dao.temporalFilter !== false, 3) |
        boolBit(dao.useNormals === true, 4);
  const daoSig =
    dao === undefined
      ? ''
      : `${daoFlags}:${dao.method ?? ''}:${dao.execution ?? ''}:${dao.levels ?? ''}`;
  const faoFlags =
    fao === undefined
      ? 0
      : boolBit(fao.enabled, 0) |
        boolBit(fao.downsample === true, 1) |
        boolBit(fao.spatialFilter !== false, 2) |
        boolBit(fao.temporalFilter !== false, 3);
  const faoSig =
    fao === undefined
      ? ''
      : `${faoFlags}:${fao.method ?? ''}:${fao.execution ?? ''}:${fao.levels ?? ''}`;
  return `${featFlags}|${input.backgroundBlurriness ?? ''}|${input.backgroundCubeMipCount ?? ''}|${input.backgroundIntensity ?? ''}|${daoSig}|${faoSig}`;
}

function serializeOutputColorFormats(formats: readonly GPUTextureFormat[]): string {
  const len = formats.length;
  if (len === 0) return '';
  if (len === 1) return formats[0] as string;
  let out = formats[0] as string;
  for (let i = 1; i < len; i++) out = `${out},${formats[i]}`;
  return out;
}

export function buildStandardTopologyMemoSignature(m: StandardTopologyMemoInput): string {
  const inp = m.input;
  const bitsA =
    boolBit(m.directTargetOutput, 0) |
    boolBit(m.hasExternalOutputTarget, 1) |
    boolBit(m.hasShadowLight, 2) |
    boolBit(m.shadowUseStaticLayer, 3) |
    boolBit(m.effectiveHasTransparent, 4) |
    boolBit(m.hasContactShadow, 5) |
    boolBit(m.effectiveHeadless, 6) |
    boolBit(m.hasDebugLines, 7) |
    boolBit(m.hasUiOverlay, 8) |
    boolBit(m.hasOpaqueDepthSnapshot, 9) |
    boolBit(m.hasOpaqueColorSnapshot, 10) |
    boolBit(m.hasPlanarReflectionInline, 11) |
    boolBit(m.supportsCompute, 12) |
    boolBit(m.supportsStorageTexture, 13) |
    boolBit(m.supportsHzbOcclusion, 14) |
    boolBit(m.supportsDepth32FloatStencil8, 15) |
    boolBit(inp.deferredPath === true, 16) |
    boolBit(inp.forwardPrepass === false, 17) |
    boolBit(inp.directOutput === true, 18) |
    boolBit(inp.directNeedsPresentBlit === true, 19) |
    boolBit(inp.mrtGBuffer === true, 20) |
    boolBit(inp.compactGbuffer === true, 21) |
    boolBit(inp.compactGbufferChannels === true, 22) |
    boolBit(inp.compositeOnly === true, 23) |
    boolBit(inp.occlusionCulling === true, 24) |
    boolBit(inp.oitEnabled === true, 25) |
    boolBit(inp.hasWaterSlw === true, 26) |
    boolBit(inp.hasSingleLayerMedium === true, 27) |
    boolBit(inp.waterUnderwater === true, 28) |
    boolBit(inp.projectedDirectionalShadow === true, 29) |
    boolBit(inp.hwrtDirectionalShadow === true, 30);

  const effectiveUnfogged =
    inp.unfoggedOpaque === true || (inp.unfoggedOpaque === undefined && m.unfoggedOpaqueCount > 0);
  const bitsB =
    boolBit(effectiveUnfogged, 0) |
    boolBit(inp.skybox !== undefined, 1) |
    boolBit(inp.backgroundTextureId !== undefined || inp.backgroundCubeTextureId !== undefined, 2) |
    boolBit(inp.outputDepthTextureId !== undefined, 3) |
    boolBit(inp.stencilRef !== undefined, 4) |
    boolBit(inp.readbackTicketId !== undefined, 5) |
    boolBit(inp.hdrReadbackTicketId !== undefined, 6) |
    boolBit(inp.ldrReadbackTicketId !== undefined, 7) |
    boolBit(inp.surfaceMipBias !== undefined, 8) |
    boolBit(m.forwardScreenShadowNeutral === true, 9) |
    boolBit(m.hasForwardOnlyDeferredMat, 10) |
    boolBit(m.hasFullDeferredContextYMat, 11) |
    boolBit(m.hasDeferredGbufferMat, 12) |
    boolBit(isVirtualShadowMapOptionEnabled(inp.virtualShadowMap), 13) |
    boolBit(m.nativeUi === 'compositor', 14) |
    boolBit(m.nativeUi === 'texture', 15) |
    boolBit(inp.forwardPrepass === 'auto', 16) |
    boolBit(inp.forwardPrepass === true, 17) |
    boolBit(m.hasSlwDeferredMat === true, 18) |
    boolBit(inp.waterPossiblyIntersecting === true, 19);

  return `${m.width}#${m.height}#${m.slwDeferredQueueCount ?? 0}#${bitsA}#${bitsB}#${m.shadowAtlasWidth}#${m.shadowAtlasHeight}#${m.primaryShadowTileDim}#${m.csmArrayLayers}#${m.spotArrayLayers}#${m.pointCubeArrayLayers}#${m.effectiveOutputFormat}#${m.effectiveHdrFormat}#${serializeOutputColorFormats(m.outputColorFormats)}#${m.forwardScreenShadowFormat ?? ''}#${m.forwardScreenRouteInput ?? ''}#${serializeEnvironmentAndOutputInput(inp)}#${serializeBackgroundAndDeferredInput(inp)}#${serializeCameraCoreFlags(inp.camera)}#${serializeCameraPostEffects(inp.camera)}`;
}

export function buildStandardTopologyMemoInput(
  host: StandardRendererPassHost,
  materialsRevision: number,
  matFlags: {
    readonly hasForwardOnlyDeferredMat: boolean;
    readonly hasFullDeferredContextYMat: boolean;
    readonly hasDeferredGbufferMat: boolean;
    readonly hasSlwDeferredMat?: boolean | undefined;
    readonly slwDeferredQueueCount?: number | undefined;
  },
  input: Omit<KernelStandardFrameInput, 'objects'>,
  sh: {
    readonly hasShadowLight: boolean;
    readonly shadowUseStaticLayer: boolean;
    readonly atlas: { readonly width: number; readonly height: number };
    readonly primaryShadowTileDim: number;
    readonly spotArrayLayers: number;
    readonly pointCubeArrayLayers: number;
  },
  csmArrayLayers: number,
  directCfg: {
    readonly directTargetOutput: boolean;
    readonly outputColorFormats: readonly GPUTextureFormat[];
    readonly hasExternalOutputTarget: boolean;
  },
  width: number,
  height: number,
  effectiveHasTransparent: boolean,
  hasContactShadow: boolean,
  effectiveOutputFormat: GPUTextureFormat,
  effectiveHeadless: boolean,
  effectiveHdrFormat: GPUTextureFormat,
  forwardScreenShadow: KernelStandardGraphTopology['forwardScreenShadow'],
  forwardScreenRouteInput: string | undefined,
  flags: {
    readonly hasDebugLines: boolean;
    readonly hasUiOverlay: boolean;
    readonly nativeUi?: 'compositor' | 'texture' | undefined;
    readonly hasOpaqueDepthSnapshot: boolean;
    readonly hasOpaqueColorSnapshot: boolean;
    readonly hasPlanarReflectionInline: boolean;
    readonly supportsHzbOcclusion: boolean;
    readonly supportsDepth32FloatStencil8: boolean;
  },
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): StandardTopologyMemoInput {
  return {
    input,
    width,
    height,
    materialsRevision,
    unfoggedOpaqueCount: host.unfoggedOpaqueMaterials.size,
    hasForwardOnlyDeferredMat: matFlags.hasForwardOnlyDeferredMat,
    hasFullDeferredContextYMat: matFlags.hasFullDeferredContextYMat,
    hasDeferredGbufferMat: matFlags.hasDeferredGbufferMat,
    hasSlwDeferredMat: matFlags.hasSlwDeferredMat,
    slwDeferredQueueCount: matFlags.slwDeferredQueueCount,
    hasShadowLight: sh.hasShadowLight,
    shadowUseStaticLayer: sh.shadowUseStaticLayer,
    shadowAtlasWidth: sh.atlas.width,
    shadowAtlasHeight: sh.atlas.height,
    primaryShadowTileDim: sh.primaryShadowTileDim,
    csmArrayLayers,
    spotArrayLayers: sh.spotArrayLayers,
    pointCubeArrayLayers: sh.pointCubeArrayLayers,
    directTargetOutput: directCfg.directTargetOutput,
    hasExternalOutputTarget: directCfg.hasExternalOutputTarget,
    outputColorFormats: directCfg.outputColorFormats,
    effectiveHasTransparent,
    hasContactShadow,
    effectiveOutputFormat,
    effectiveHeadless,
    effectiveHdrFormat,
    forwardScreenShadowFormat: forwardScreenShadow?.sceneReceiver
      ? 'scene'
      : forwardScreenShadow?.format,
    forwardScreenShadowNeutral: forwardScreenShadow?.neutral,
    forwardScreenRouteInput,
    hasDebugLines: flags.hasDebugLines,
    hasUiOverlay: flags.hasUiOverlay,
    nativeUi: flags.nativeUi,
    hasOpaqueDepthSnapshot: flags.hasOpaqueDepthSnapshot,
    hasOpaqueColorSnapshot: flags.hasOpaqueColorSnapshot,
    hasPlanarReflectionInline: flags.hasPlanarReflectionInline,
    supportsHzbOcclusion: flags.supportsHzbOcclusion,
    supportsDepth32FloatStencil8: flags.supportsDepth32FloatStencil8,
    supportsCompute: host.supportsCompute,
    supportsStorageTexture: host.supportsStorageTexture,
    features,
  };
}

export class StandardTopologyMemoizer {
  private lastSignature: string | undefined;
  private lastResult: BuiltStandardTopologyResult | undefined;
  private hits = 0;
  private misses = 0;

  match(
    memoInput: StandardTopologyMemoInput,
    sig: string,
  ): BuiltStandardTopologyResult | undefined {
    // A feature can resize its attachments without changing its name or stage.
    // Evaluate the graph's own key against the matching view topology.
    if (
      this.lastResult !== undefined &&
      this.lastSignature === sig &&
      this.lastResult.featureKey ===
        encodeFeatureTopologyKey(memoInput.features, this.lastResult.topology)
    ) {
      this.hits += 1;
      return this.lastResult;
    }
    return undefined;
  }

  store(sig: string, computed: BuiltStandardTopologyResult): BuiltStandardTopologyResult {
    this.misses += 1;
    this.lastSignature = sig;
    this.lastResult = computed;
    return computed;
  }

  resolve(
    memoInput: StandardTopologyMemoInput,
    compute: () => BuiltStandardTopologyResult,
  ): BuiltStandardTopologyResult {
    const sig = buildStandardTopologyMemoSignature(memoInput);
    const hit = this.match(memoInput, sig);
    if (hit !== undefined) return hit;
    return this.store(sig, compute());
  }

  invalidate(): void {
    this.lastSignature = undefined;
    this.lastResult = undefined;
  }

  stats(): { readonly hits: number; readonly misses: number } {
    return { hits: this.hits, misses: this.misses };
  }
}

export function isStandardContactShadowDisallowed(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
): boolean {
  return (
    directTargetOutput ||
    input.compositeOnly === true ||
    input.outputDepthTextureId !== undefined ||
    (input.deferredPath !== true && input.forwardPrepass === false)
  );
}

export function resolveStandardTopologyForwardRouteInput(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): 'none' | 'route-a' | 'route-b' | undefined {
  if (input.compositeOnly === true || input.outputDepthTextureId !== undefined) return 'none';
  return input.forwardScreenRoute === 'auto' ? undefined : input.forwardScreenRoute;
}

export function hasCubemapOnlyForwardIbl(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): boolean {
  return (
    input.envPrefilter2dTextureId === undefined &&
    (input.envCubeIntensity ?? 0) > 0 &&
    (input.envCubeTextureId !== undefined || input.envCubeSource === 'physical-atmosphere')
  );
}

export function resolveStandardVisibilityTopologyOverlay(
  host: StandardRendererPassHost,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  baseBuilt: { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
  activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  width: number,
  height: number,
  clusterLodMainPlan?: ClusterLodPreparedViewPlan,
) {
  const visibilityPlan = host.prepareVisibilityBufferForTopology(
    input,
    baseBuilt.topology,
    activeFeatures,
    width,
    height,
    clusterLodMainPlan,
  );
  if (visibilityPlan?.active !== true) {
    return { topology: baseBuilt.topology, topoKey: baseBuilt.topoKey, visibilityPlan };
  }
  const hasVbDebugRb =
    input.visibilityHitReadbackTicketId !== undefined ||
    input.visibilityMaskReadbackTicketId !== undefined ||
    input.visibilityGbufferReadbackTickets !== undefined;
  return {
    topology: {
      ...baseBuilt.topology,
      visibilityBuffer: true,
      ...(hasVbDebugRb ? { visibilityDebugReadbacks: true } : {}),
    },
    topoKey: `${baseBuilt.topoKey}:vb1${hasVbDebugRb ? ':vbrb' : ''}`,
    visibilityPlan,
  };
}

export interface StandardTopologyStability {
  readonly hasTransparent: boolean;
  readonly hasShadowLight: boolean;
  readonly primeBuiltinShadowShaders: boolean;
}

function hasAnySpotLight(lights: Omit<KernelStandardFrameInput, 'objects'>['lights']): boolean {
  if (lights === undefined) return false;
  for (let i = 0; i < lights.length; i++) {
    if (lights[i]?.kind === 'spot') return true;
  }
  return false;
}

/**
 * Keeps Deferred 4-BGL `standard-forward-transparent` and typed `standard-shadow-spot-*`
 * topology-stable behind existing per-frame `when()` guards so `0 -> 1` transparent object
 * or local spotlight activation incurs zero RenderGraph recompilation and zero GPU/VRAM cost
 * while inactive.
 */
export function resolveStandardTopologyStability(
  supportsScene4Bgl: boolean,
  directTargetOutput: boolean,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  sh: { readonly hasShadowLight: boolean; readonly spotArrayLayers: number },
  effectiveHasTransparent: boolean,
): StandardTopologyStability {
  const canReserve = supportsScene4Bgl && !directTargetOutput && input.compositeOnly !== true;
  const hasTransparent =
    effectiveHasTransparent ||
    (canReserve && input.deferredPath === true && input.camera.skipTransparent !== true);
  const vsmOrSpot =
    isVirtualShadowMapOptionEnabled(input.virtualShadowMap) || hasAnySpotLight(input.lights);
  const reserveTypedSpot =
    canReserve && sh.spotArrayLayers > 0 && (input.deferredPath === true || vsmOrSpot);
  return {
    hasTransparent,
    hasShadowLight: sh.hasShadowLight || reserveTypedSpot,
    primeBuiltinShadowShaders: reserveTypedSpot && (sh.hasShadowLight || vsmOrSpot),
  };
}

export function canUseStandardGeneralOcclusion(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
  sampleCount: number,
  hasScreenShadow: boolean,
  supportsHzbOcclusion: boolean,
): boolean {
  return (
    input.visibleSurface === undefined &&
    input.occlusionCulling === true &&
    input.geometryLane !== 'direct' &&
    !directTargetOutput &&
    input.outputDepthTextureId === undefined &&
    sampleCount === 1 &&
    !hasScreenShadow &&
    supportsHzbOcclusion
  );
}
