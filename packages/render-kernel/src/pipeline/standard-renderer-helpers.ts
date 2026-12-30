export {
  buildStandardTopologyKey,
  computeMaterialRenderStateBits,
  packMaterialParams,
  packStandardViewTailUniforms,
} from '@forgeax/engine-shader/kernel-frame';

import {
  buildCustomShaderAttachments,
  buildCustomShaderPipelineOptions,
  buildLazyDeferredGbufferQueueEntry,
  type CachedMeshRecord,
  computeRectShadowMatrixReverseZ,
  computeSpotShadowMatrixReverseZ,
  type DynamicGiCustomHitMaterialEntry,
  getCompiledCustomShaderId,
  isDirectionalShadowCaster,
  isSceneShadowCaster,
  isVirtualShadowMapPlanCurrent,
  type KernelCustomDeferredGbufferQueue,
  type KernelResourceKey,
  type KernelStandardCameraInput,
  type KernelStandardCloudShadow,
  type KernelStandardCompositeFrameInput,
  type KernelStandardCustomShaderOptions,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardPipelineFrame,
  type KernelStandardRenderObjectInput,
  type KernelStandardSceneStats,
  type KernelStandardSubmeshInput,
  type PlanarPrefilterMipGenDesc,
  SINGLE_WEIGHT_VERTEX_BYTES,
  type StandardRendererPassHost,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
  supportsSplitUpload,
} from '@forgeax/engine-shader/kernel-frame';
import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  KernelCullParams,
  KernelShaderProgramDesc,
  RenderKernelExecutionTarget,
} from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, type TextureFormatCode } from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import type { CompiledKernelGraphInfo, KernelRenderFeature } from '../graph/types.js';
import type {
  BufferId,
  DynamicTextureId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import type { SceneDeltaWriter, SceneInstancedBatchInput } from '../scene-delta.js';
import type { KernelSceneObjects, SceneObjectRecord } from '../scene-objects.js';
import { KERNEL_VERTEX_LAYOUT_SKINNED, KERNEL_VERTEX_LAYOUT_STANDARD } from './shaders.js';
import type {
  CachedCustomShaderRecord,
  CachedMaterialRecord,
} from './standard-renderer-resources.js';

export interface StandardUiOverlayUploadState {
  nativeRoute: 'compositor' | 'texture' | undefined;
  texId: DynamicTextureId | undefined;
  width: number;
  height: number;
  revision: number;
  active: boolean;
}

export function ensureStandardUiTarget(
  assets: KernelAssetApi,
  state: StandardUiOverlayUploadState,
  width: number,
  height: number,
): Result<DynamicTextureId, KernelError> {
  if (state.texId !== undefined) return ok(state.texId);
  const created = assets.createDynamicTexture({
    width,
    height,
    format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
    label: 'standard.ui-overlay',
  });
  if (created.ok) state.texId = created.value;
  return created;
}

export function uploadStandardUiOverlay(
  assets: KernelAssetApi,
  state: StandardUiOverlayUploadState,
  width: number,
  height: number,
  rgbaBytes: Uint8Array,
  revision?: number,
): Result<
  { readonly resized: boolean; readonly rev: number; readonly invalidated: boolean },
  KernelError
> {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  // Native dimensions describe the viewport, not necessarily the texture backing the ID.
  const sameSizeExisting =
    state.nativeRoute === undefined &&
    state.texId !== undefined &&
    state.width === w &&
    state.height === h;
  const target = ensureStandardUiTarget(assets, state, w, h);
  if (!target.ok) return target;
  const rev = revision ?? state.revision + 1;
  let resized: boolean;
  if (sameSizeExisting && assets.uploadDynamicTextureAsync !== undefined) {
    const asyncRes = assets.uploadDynamicTextureAsync(target.value, rev, w, h, rgbaBytes);
    if (!asyncRes.ok) return asyncRes;
    resized = false;
  } else {
    const up = assets.uploadDynamicTexture(target.value, rev, w, h, rgbaBytes);
    if (!up.ok) return up;
    resized = up.value;
  }
  state.revision = rev;
  state.width = w;
  state.height = h;
  const invalidated = !state.active || state.nativeRoute !== undefined;
  state.nativeRoute = undefined;
  state.active = true;
  return ok({ resized, rev, invalidated });
}

export interface StandardDebugLinesUploadState {
  buffer: BufferId | undefined;
  capacityBytes: number;
  vertexCount: number;
}

export function uploadStandardDebugLines(
  assets: KernelAssetApi,
  state: StandardDebugLinesUploadState,
  vertices: Float32Array,
  vertexCopyDstUsage: number,
): Result<{ readonly invalidated: boolean }, KernelError> {
  const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  if (state.buffer === undefined || bytes.byteLength > state.capacityBytes) {
    if (state.buffer !== undefined) assets.destroyBuffer(state.buffer);
    const cap = Math.max(4096, bytes.byteLength * 2);
    const created = assets.createBuffer(
      { size: cap, usage: vertexCopyDstUsage, label: 'standard.debug-lines' },
      bytes,
    );
    if (!created.ok) return created;
    state.buffer = created.value;
    state.capacityBytes = cap;
  } else {
    const w = assets.writeBuffer(state.buffer, 0, bytes);
    if (!w.ok) return w;
  }
  const hadLines = state.vertexCount > 0;
  state.vertexCount = Math.floor(vertices.length / 7);
  return ok({ invalidated: !hadLines && state.vertexCount > 0 });
}

/** Flat camera, lighting and draw inputs accepted by the renderer shorthand. */
export interface StandardFrameShorthand {
  readonly width: number;
  readonly height: number;
  readonly viewMatrix?: Float32Array | undefined;
  readonly projMatrix?: Float32Array | undefined;
  readonly viewProjMatrix: Float32Array;
  readonly cameraPos: readonly [number, number, number];
  readonly clearColor?: readonly [number, number, number, number] | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunColor?: readonly [number, number, number] | undefined;
  readonly sunIntensity?: number | undefined;
  readonly lights?: readonly KernelStandardLightInput[] | undefined;
  readonly draws?:
    | readonly {
        readonly id: number;
        readonly meshKey: KernelResourceKey;
        readonly materialKey: KernelResourceKey;
        readonly transform: Float32Array;
      }[]
    | undefined;
  readonly objects?: readonly KernelStandardRenderObjectInput[] | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly clippingPlanes?: readonly ArrayLike<number>[] | undefined;
  readonly deferredPath?: boolean | undefined;
  readonly compactGbuffer?: boolean | undefined;
  readonly visibilityBuffer?: boolean | undefined;
}

export function expandStandardFrame(input: StandardFrameShorthand): KernelStandardFrameInput {
  const planes = input.clippingPlanes?.map(
    (cp) => [cp[0] ?? 0, cp[1] ?? 0, cp[2] ?? 0, cp[3] ?? 0] as const,
  );
  const lights: KernelStandardLightInput[] = input.lights
    ? [...input.lights]
    : input.sunDirection !== undefined
      ? [
          {
            id: 0,
            kind: 'directional',
            direction: input.sunDirection,
            color: input.sunColor ?? [1, 1, 1],
            intensity: input.sunIntensity ?? 1,
          },
        ]
      : [];
  const objects: KernelStandardRenderObjectInput[] = input.objects
    ? [...input.objects]
    : (input.draws ?? []).map((d) => ({
        entityId: d.id,
        meshKey: d.meshKey,
        materialKey: d.materialKey,
        worldMatrix: d.transform,
      }));
  return {
    width: input.width,
    height: input.height,
    camera: {
      viewProj: input.viewProjMatrix,
      ...(input.viewMatrix !== undefined ? { view: input.viewMatrix } : {}),
      ...(input.projMatrix !== undefined ? { proj: input.projMatrix } : {}),
      position: input.cameraPos,
      ...(input.clearColor !== undefined ? { clearColor: input.clearColor } : {}),
      ...(planes?.[0] !== undefined ? { clippingPlane: planes[0] } : {}),
      ...(planes?.[1] !== undefined ? { clippingPlane1: planes[1] } : {}),
      ...(planes !== undefined && planes.length > 0 ? { clippingPlanes: planes } : {}),
    },
    lights,
    objects,
    ...(input.readbackTicketId !== undefined ? { readbackTicketId: input.readbackTicketId } : {}),
    ...(input.deferredPath !== undefined ? { deferredPath: input.deferredPath } : {}),
    ...(input.compactGbuffer !== undefined ? { compactGbuffer: input.compactGbuffer } : {}),
    ...(input.visibilityBuffer !== undefined ? { visibilityBuffer: input.visibilityBuffer } : {}),
  };
}

export function requiresSynchronousReadback(input: KernelStandardCompositeFrameInput): boolean {
  return (
    input.readbackTicketId !== undefined ||
    input.hdrReadbackTicketId !== undefined ||
    input.ldrReadbackTicketId !== undefined ||
    input.visibleSurfaceReadbackTicketId !== undefined ||
    input.geometryRoutingReadbackTicketId !== undefined ||
    (input.snapshotCopies?.length ?? 0) > 0 ||
    (input.extraReadbacks?.length ?? 0) > 0
  );
}

export function resolveWaterSlwDynamicGiPrepassKey(
  customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
): KernelResourceKey | undefined {
  if (customShaders.has('ecs.water:slw-dynamic-gi-prepass-4bgl')) {
    return 'ecs.water:slw-dynamic-gi-prepass-4bgl';
  }
  return customShaders.has('ecs.water:slw-dynamic-gi-prepass-4bgl-compact')
    ? 'ecs.water:slw-dynamic-gi-prepass-4bgl-compact'
    : undefined;
}

export function assignCustomPassFrameFields(
  out: {
    resolveShaderForPass?: KernelStandardPipelineFrame['resolveShaderForPass'];
    customDeferredGbufferQueues: KernelStandardPipelineFrame['customDeferredGbufferQueues'];
    customScreenShadowQueues: KernelStandardPipelineFrame['customScreenShadowQueues'];
    customGBufferQueues: KernelStandardPipelineFrame['customGBufferQueues'];
    customCardCaptureQueues: KernelStandardPipelineFrame['customCardCaptureQueues'];
    customHitEvalMaterials: KernelStandardPipelineFrame['customHitEvalMaterials'];
    waterSlwDynamicGiPrepassShaderKey: KernelResourceKey | undefined;
    waterSlwDynamicGiPrepassShaderId: ShaderProgramId | undefined;
  },
  host: Pick<
    StandardRendererPassHost,
    | 'resolveShaderForPass'
    | 'customDeferredGbufferQueueList'
    | 'customScreenShadowQueueList'
    | 'customGBufferQueueList'
    | 'customCardCaptureQueueList'
    | 'customHitEvalMaterials'
    | 'waterSlwDynamicGiPrepassShaderKey'
    | 'waterSlwDynamicGiPrepassShaderId'
  >,
): void {
  out.resolveShaderForPass = host.resolveShaderForPass;
  out.customDeferredGbufferQueues = host.customDeferredGbufferQueueList;
  out.customScreenShadowQueues = host.customScreenShadowQueueList;
  out.customGBufferQueues = host.customGBufferQueueList;
  out.customCardCaptureQueues = host.customCardCaptureQueueList;
  out.customHitEvalMaterials = host.customHitEvalMaterials;
  out.waterSlwDynamicGiPrepassShaderKey = host.waterSlwDynamicGiPrepassShaderKey;
  out.waterSlwDynamicGiPrepassShaderId = host.waterSlwDynamicGiPrepassShaderId;
}

export function removeDerivedCustomShaders(
  customShaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  baseKey: KernelResourceKey,
  baseRecord: CachedCustomShaderRecord,
  destroyProgram: (id: ShaderProgramId) => void,
): void {
  const candidates: KernelResourceKey[] = [`${String(baseKey)}:full-sss`];
  const baseTemp = baseRecord.options.temporalVariant?.key;
  if (baseTemp !== undefined) {
    candidates.push(baseTemp, `${String(baseTemp)}:full-sss`);
  }
  for (let i = 0; i < candidates.length; i++) {
    const dk = candidates[i] as KernelResourceKey;
    const derived = customShaders.get(dk);
    if (derived === undefined || derived.derivedLazy !== true) continue;
    customShaders.delete(dk);
    if (derived.compiledShaderId !== undefined && derived.compiledShaderId !== 0) {
      destroyProgram(derived.compiledShaderId);
    }
  }
}

export function upsertCustomSlwDeferredQueue(
  existing: readonly KernelCustomDeferredGbufferQueue[],
  customShaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  input: KernelStandardMaterialInput,
  fullSssKey: KernelResourceKey | undefined,
): KernelCustomDeferredGbufferQueue[] {
  const gbufKey = input.customDeferredGbufferShaderKey;
  if (gbufKey === undefined) return [...existing];
  const compactKey = input.compactDeferredShaderKey;
  const screenShadowKey = input.customScreenShadowShaderKey;
  const skinned = input.skinned === true;
  const entry = buildLazyDeferredGbufferQueueEntry(
    customShaders,
    2550,
    gbufKey,
    compactKey,
    fullSssKey,
    screenShadowKey,
    skinned,
  );
  return [...existing.filter((e) => Boolean(e.skinned) !== skinned), entry];
}

export function buildCustomHitEvalMaterials(
  materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>,
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
): readonly DynamicGiCustomHitMaterialEntry[] {
  const out: DynamicGiCustomHitMaterialEntry[] = [];
  const emptyExtra = [] as const;
  for (const mat of materials.values()) {
    const hitKey = mat.input.customRtHitEvalShaderKey;
    const wpoKey = mat.input.customRtWpoDeformShaderKey;
    const hasHit = hitKey !== undefined && shaders.has(hitKey);
    const hasWpo = wpoKey !== undefined && shaders.has(wpoKey);
    if (!hasHit && !hasWpo) continue;
    const hitId = hasHit ? getCompiledCustomShaderId(shaders.get(hitKey)) : undefined;
    const wpoId = hasWpo ? getCompiledCustomShaderId(shaders.get(wpoKey)) : undefined;
    const extraBindings = mat.input.customRtHitEvalExtraBindings ?? emptyExtra;
    const variantIds = [
      mat.materialId,
      mat.skinnedMaterialId,
      mat.clipCapMaterialId,
      mat.clipCapSkinnedMaterialId,
    ];
    for (const vid of variantIds) {
      if (vid === undefined || vid === 0) continue;
      out.push({
        materialId: vid,
        ...(hasHit ? { evalShaderKey: hitKey } : {}),
        ...(hitId === undefined ? {} : { evalShaderId: hitId }),
        extraBindings,
        ...(hasWpo ? { wpoDeformShaderKey: wpoKey } : {}),
        ...(wpoId === undefined ? {} : { wpoDeformShaderId: wpoId }),
      });
    }
  }
  return out;
}

export function buildCompiledGraphPassLabels(info: CompiledKernelGraphInfo): string[] {
  const labels = ['', ...info.passes.map((pass) => pass.name)];
  for (const batch of info.rasterBatches) {
    labels[batch.first + 1] = batch.name;
    // The tail never starts a physical pass. Reuse its slot for the shorter batch.
    if (batch.nameWithoutTail !== undefined) labels[batch.last + 1] = batch.nameWithoutTail;
  }
  return labels;
}

export function clearStandardRendererResources(
  assets: KernelAssetApi,
  maps: {
    readonly meshes: Map<KernelResourceKey, { readonly meshId: number }>;
    readonly textures: Map<KernelResourceKey, number>;
    readonly externalTextureKeys: Set<KernelResourceKey>;
    readonly samplers: Map<KernelResourceKey, number>;
    readonly customShaders: Map<
      KernelResourceKey,
      { readonly compiledShaderId?: number | undefined }
    >;
    readonly planarPrefilterShaders: Map<KernelResourceKey, number>;
  },
): void {
  for (const m of maps.meshes.values()) assets.destroyMesh(m.meshId as never);
  for (const [key, t] of maps.textures) {
    if (!maps.externalTextureKeys.has(key)) assets.destroyTexture(t as never);
  }
  maps.externalTextureKeys.clear();
  for (const smp of maps.samplers.values()) assets.destroySampler(smp as never);
  maps.samplers.clear();
  for (const cs of maps.customShaders.values()) {
    if (cs.compiledShaderId) assets.destroyShaderProgram(cs.compiledShaderId as never);
  }
  for (const sid of maps.planarPrefilterShaders.values()) {
    assets.destroyShaderProgram(sid as never);
  }
  maps.planarPrefilterShaders.clear();
  maps.meshes.clear();
  maps.textures.clear();
  maps.customShaders.clear();
}

export function buildStandardRendererStats(
  input: Omit<
    KernelStandardSceneStats,
    | 'shadowStaticLayerHits'
    | 'shadowStaticLayerRebuilds'
    | 'shadowSkippedSlots'
    | 'graphCompilations'
    | 'graphCacheHits'
  >,
  cacheStats: { readonly compilations: number; readonly cacheHits: number },
  shadowInspect: {
    readonly staticLayerHits: number;
    readonly staticLayerRebuilds: number;
    readonly skippedSlots: number;
  },
): KernelStandardSceneStats {
  return {
    ...input,
    graphCompilations: cacheStats.compilations,
    graphCacheHits: cacheStats.cacheHits,
    shadowStaticLayerHits: shadowInspect.staticLayerHits,
    shadowStaticLayerRebuilds: shadowInspect.staticLayerRebuilds,
    shadowSkippedSlots: shadowInspect.skippedSlots,
  };
}

export function clearStandardRendererMaps(maps: readonly { clear(): void }[]): void {
  for (let i = 0; i < maps.length; i++) maps[i]?.clear();
}

export type DeferredMethod = 'submitPipelinedFrameAsync' | 'enqueueFrame';
export type RecordingTarget<T extends DeferredMethod> = Required<
  Pick<RenderKernelExecutionTarget, 'preparePipelinedRecorder' | T>
>;
export function supportsRecording<T extends DeferredMethod>(
  kernel: RenderKernelExecutionTarget,
  method: T,
): kernel is RenderKernelExecutionTarget & RecordingTarget<T> {
  return (
    typeof kernel.preparePipelinedRecorder === 'function' && typeof kernel[method] === 'function'
  );
}

export interface DisplaySubmission extends StagedScene {
  readonly kind: 'display';
  readonly culls: KernelCullParams[];
  readonly target: RecordingTarget<'enqueueFrame'>;
}

export interface ScenePacket extends StagedScene {
  readonly kind: 'packet';
  readonly culls: KernelCullParams[];
  readonly target: RecordingTarget<'submitPipelinedFrameAsync'>;
}

export interface StagedScene {
  readonly delta: SceneDeltaWriter | undefined;
  readonly shadowChanged: boolean;
}
export type PacketAdmission = Pick<FrameSubmitReceipt, 'frameId' | 'mergedPassCount'>;

export function disposeStandardRendererSubsystems(
  disposables: readonly { dispose(): void }[],
  maps: readonly { clear(): void }[],
): void {
  for (let i = 0; i < disposables.length; i++) disposables[i]?.dispose();
  clearStandardRendererMaps(maps);
}

export function buildCustomShaderDesc(
  key: KernelResourceKey,
  code: string,
  options: KernelStandardCustomShaderOptions,
  layoutFamilyId: number,
  hdrFormat: GPUTextureFormat,
  supportsCubeArrayDepth: boolean,
  supportsForwardExtras: boolean,
): KernelShaderProgramDesc {
  const isDepthOnly = options.colorFormats !== undefined && options.colorFormats.length === 0;
  const fragEntry = options.fragmentEntryPoint ?? (isDepthOnly ? undefined : 'fs_main');
  const c0 = supportsCubeArrayDepth ? code : stripUnsupportedPointShadowCubeArrayWgsl(code);
  return {
    code: !supportsForwardExtras ? stripUnsupportedForwardExtrasWgsl(c0) : c0,
    vertexEntryPoint: options.vertexEntryPoint ?? (isDepthOnly ? 'vs_shadow' : 'vs_main'),
    ...(fragEntry === undefined ? {} : { fragmentEntryPoint: fragEntry }),
    layoutFamilyId,
    vertexBufferLayouts:
      options.vertexBufferLayouts ??
      (options.skinned === true ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD),
    ...(options.prewarmDepthOnly === true ? { prewarmDepthOnly: true } : {}),
    ...buildCustomShaderAttachments(options, isDepthOnly, hdrFormat),
    ...buildCustomShaderPipelineOptions(options),
    label: options.label ?? `standard.custom.${String(key)}`,
  };
}

export function hasCubemapOnlyForwardIbl(input: {
  readonly envPrefilter2dTextureId?: unknown;
  readonly envCubeIntensity?: number | undefined;
  readonly envCubeTextureId?: unknown;
  readonly envCubeSource?: string | undefined;
}): boolean {
  return (
    input.envPrefilter2dTextureId === undefined &&
    (input.envCubeIntensity ?? 0) > 0 &&
    (input.envCubeTextureId !== undefined || input.envCubeSource === 'physical-atmosphere')
  );
}

export function writePointShadowFaceSlots(
  baseSlot: number,
  layerMask: number,
  pos: readonly [number, number, number],
  cameraViewProj: Float32Array,
  cascadeLayerMasks: Uint32Array,
  cascadeVps: readonly Float32Array[],
  cascadeCamPositions: readonly [number, number, number][],
  cascadeViewUboF32: readonly Float32Array[],
  cascadeCullVps: readonly Float32Array[],
): void {
  const mask = layerMask >>> 0;
  for (let f = 0; f < 6; f++) {
    const slot = baseSlot + f;
    cascadeLayerMasks[slot] = mask;
    const vpOut = cascadeVps[slot] as Float32Array;
    const camPos = cascadeCamPositions[slot] as [number, number, number];
    camPos[0] = pos[0];
    camPos[1] = pos[1];
    camPos[2] = pos[2];
    const cUbo = cascadeViewUboF32[slot] as Float32Array;
    cUbo.set(cameraViewProj, 0);
    cUbo.set(vpOut, 16);
    cUbo.fill(0, 32, 40);
    (cascadeCullVps[slot] as Float32Array).set(vpOut, 0);
  }
}

export function resolveSkylightViewArgs(
  sky: KernelStandardFrameInput['skylight'],
  ambient: readonly [number, number, number] | undefined,
  defaultSky: readonly [number, number, number],
  defaultGround: readonly [number, number, number],
): {
  readonly skyColor: readonly [number, number, number];
  readonly intensity: number;
  readonly groundColor: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
} {
  return {
    skyColor: sky?.skyColor ?? ambient ?? defaultSky,
    intensity: sky?.intensity ?? (ambient !== undefined ? 1.0 : 0.35),
    groundColor: sky?.groundColor ?? sky?.skyColor ?? ambient ?? defaultGround,
    direction: sky?.direction ?? [0, 1, 0],
  };
}

export function isLocalPerspectiveShadowCaster(l: KernelStandardLightInput): boolean {
  return (l.kind === 'spot' || l.kind === 'rect') && l.castShadow === true && l.intensity > 0;
}

export function isSecondaryDirectionalShadowCaster(
  l: KernelStandardLightInput,
  index: number,
  primaryDirIdx: number,
): boolean {
  return index !== primaryDirIdx && isDirectionalShadowCaster(l);
}

export function computeLocalPerspectiveShadowMatrix(
  light: KernelStandardLightInput,
  pos: readonly [number, number, number],
  dir: readonly [number, number, number],
  vpOut: Float32Array,
  viewScratch: Float32Array,
  projScratch: Float32Array,
): void {
  if (light.kind === 'rect') {
    const far = Math.max(
      2,
      light.shadowDistance ?? (light.rectRange && light.rectRange < 1e7 ? light.rectRange : 40),
    );
    const hh = light.rectHalfHeight ?? [0, 1, 0, 0.5];
    computeRectShadowMatrixReverseZ(
      pos,
      dir,
      Math.max(0.05, light.range ?? 0.5),
      [hh[0], hh[1], hh[2]],
      Math.max(0.05, hh[3]),
      light.shadowNear ?? 0.1,
      far,
      vpOut,
      viewScratch,
      projScratch,
    );
    return;
  }
  const outerCos = Math.max(-0.99, Math.min(0.99, light.outerConeCos ?? 0.5));
  const far = Math.max(
    2,
    light.shadowDistance ?? (light.range && light.range < 1e7 ? light.range : 40),
  );
  const near = Math.max(0.05, Math.min(far * 0.9, light.shadowNear ?? 0.25));
  computeSpotShadowMatrixReverseZ(pos, dir, outerCos, near, far, vpOut, viewScratch, projScratch);
}

/** Coordinates feature frame-submission callbacks across single views and nested frame batches. */
export class FrameBatchNotificationTracker {
  private depth = 0;
  private pendingStatus: 'ready' | 'pending-pipelines' | undefined;
  private abortEpoch = 0;
  private discardNotified = false;

  begin(): void {
    if (this.depth === 0) this.discardNotified = false;
    this.depth += 1;
  }

  get nested(): boolean {
    return this.depth > 1;
  }

  get readyForSubmission(): boolean {
    return this.depth === 1 && this.pendingStatus === 'ready';
  }

  beginPreparation(): number {
    this.discardNotified = false;
    return this.abortEpoch;
  }

  // The current view can fail after a backend callback has aborted the batch.
  // Keep its notification independent of earlier submitted views in the batch.
  discardFrame(abortEpoch: number): boolean {
    if (abortEpoch !== this.abortEpoch) return false;
    this.discardNotified = true;
    return true;
  }

  settleFrame(
    ready: boolean,
    notify: (submitted: boolean) => void,
    abortEpoch = this.abortEpoch,
  ): void {
    // A canceled pending receipt cannot block a later batch's ready views.
    if (!ready && abortEpoch !== this.abortEpoch) return;
    if (this.depth > 0) {
      this.pendingStatus =
        this.pendingStatus === 'pending-pipelines' || !ready ? 'pending-pipelines' : 'ready';
    } else {
      this.discardNotified = !ready;
      notify(ready);
    }
  }

  end(ok: boolean, notify: (submitted: boolean) => void): void {
    if (this.depth === 0) return;
    this.depth--;
    if (!ok) {
      this.closeFailedBatch(notify);
    } else if (this.depth === 0 && this.pendingStatus !== undefined) {
      const st = this.pendingStatus;
      this.pendingStatus = undefined;
      this.settleFrame(st === 'ready', notify);
    }
  }

  abort(notify: (submitted: boolean) => void): void {
    if (this.depth === 0) return;
    this.depth = 0;
    this.closeFailedBatch(notify);
  }

  private closeFailedBatch(notify: (submitted: boolean) => void): void {
    this.abortEpoch++;
    this.pendingStatus = undefined;
    if (this.discardNotified) return;
    this.discardNotified = true;
    notify(false);
  }
}

export function normalizeStandardSubmeshes(
  inputSubmeshes: readonly KernelStandardSubmeshInput[] | undefined,
  vertexCount: number,
  indexCount: number,
) {
  const raw =
    inputSubmeshes && inputSubmeshes.length > 0
      ? inputSubmeshes
      : [{ firstIndex: 0, indexCount, baseVertex: 0, firstVertex: 0, vertexCount }];
  return raw.map((s) => ({
    firstIndex: s.firstIndex ?? 0,
    indexCount: s.indexCount ?? indexCount,
    baseVertex: s.baseVertex ?? 0,
    firstVertex: s.firstVertex ?? 0,
    vertexCount: s.vertexCount ?? (s.indexCount !== undefined ? 0 : vertexCount),
  }));
}

export function resolveSplitMesh(
  input: KernelStandardMeshInput,
  scene4Bgl: boolean,
  splitStreams?: boolean,
): KernelStandardMeshInput | undefined {
  if (
    !supportsSplitUpload(scene4Bgl, splitStreams) ||
    input.splitVertexData === undefined ||
    input.vertexStreams === undefined ||
    input.vertexStreams.length === 0
  ) {
    return undefined;
  }
  return input;
}

export function resolveStandardMeshVertexCount(
  input: KernelStandardMeshInput,
  stride: number,
): number {
  return input.vertexCount ?? Math.floor(input.vertices.length / stride);
}

export function buildCachedStandardMeshRecord(params: {
  readonly meshId: import('../handles.js').MeshId;
  readonly input: KernelStandardMeshInput;
  readonly skinned: boolean;
  readonly stride: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly isUint32Index: boolean;
  readonly topologyCode: number;
  readonly submeshes: CachedMeshRecord['submeshes'];
  readonly split: KernelStandardMeshInput | undefined;
  readonly uvTail: KernelStandardMeshInput['uniformUvTail'];
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}): CachedMeshRecord {
  const { input, stride, split } = params;
  return {
    meshId: params.meshId,
    skinned: params.skinned,
    singleJointMax:
      split === undefined && (stride === 20 || stride * 4 === SINGLE_WEIGHT_VERTEX_BYTES)
        ? input.singleJointMax
        : undefined,
    indexCount: params.indexCount,
    vertexCount: params.vertexCount,
    isUint32Index: params.isUint32Index,
    topologyCode: params.topologyCode,
    vertexStrideBytes: stride * 4,
    uniformUvStream: params.uvTail?.stream,
    ...(split?.vertexStreams !== undefined
      ? { hasSplitStreams: true, vertexStreams: split.vertexStreams }
      : {}),
    revision: 1,
    submeshes: params.submeshes,
    boundsMin: params.bounds.min,
    boundsMax: params.bounds.max,
  };
}

/** Full-row replacement may not resize a packed mesh back to the legacy layout.
 * Return false to let the bridge register a new revision and reselect the layout. */
export function acceptsVertexReplacement(mesh: CachedMeshRecord, vertices: Float32Array): boolean {
  if (!mesh.skinned || mesh.vertexStrideBytes !== SINGLE_WEIGHT_VERTEX_BYTES) return true;
  return (
    vertices.byteLength ===
    mesh.vertexCount * SINGLE_WEIGHT_VERTEX_BYTES + (mesh.uniformUvStream?.size ?? 0)
  );
}

export function resolveHostShadowCasterCounts(
  host: {
    readonly objects: {
      readonly staticShadowCasters: number;
      readonly dynamicShadowCasters: number;
    };
    capturePendingVirtualShadowBounds(
      opt: KernelStandardFrameInput['virtualShadowMap'],
    ): { readonly staticCasterCount: number; readonly dynamicCasterCount: number } | undefined;
  },
  opt: KernelStandardFrameInput['virtualShadowMap'],
): { readonly staticCasterCount: number; readonly dynamicCasterCount: number } {
  return (
    host.capturePendingVirtualShadowBounds(opt) ?? {
      staticCasterCount: host.objects.staticShadowCasters,
      dynamicCasterCount: host.objects.dynamicShadowCasters,
    }
  );
}

export class StandardShadowBoundsCoordinator {
  private skinPoseDirty = false;
  private readonly casterCounts = { staticCasterCount: 0, dynamicCasterCount: 0 };
  private readonly rootObjects: KernelSceneObjects;
  private readonly sceneSources: ReadonlyMap<
    KernelResourceKey,
    import('@forgeax/engine-shader/kernel-frame').KernelSceneSource
  >;
  private readonly getVsm: () =>
    | import('@forgeax/engine-shader/feature-vsm').RendererVirtualShadowMapState
    | undefined;

  private readonly handleSceneObjectsCleared = (objects: KernelSceneObjects): void => {
    if (objects !== this.rootObjects) this.rootObjects.consumeShadowChanges(objects, true);
    this.getVsm()?.onSceneObjectsCleared(objects);
  };

  private readonly trackInstanceBatch = (batch: SceneInstancedBatchInput): void => {
    this.rootObjects.recordInstanceBatch(this.findObjectRow(batch.objectId), batch);
  };

  constructor(
    rootObjects: KernelSceneObjects,
    sceneSources: ReadonlyMap<
      KernelResourceKey,
      import('@forgeax/engine-shader/kernel-frame').KernelSceneSource
    >,
    getVsm: () =>
      | import('@forgeax/engine-shader/feature-vsm').RendererVirtualShadowMapState
      | undefined,
  ) {
    this.rootObjects = rootObjects;
    this.sceneSources = sceneSources;
    this.getVsm = getVsm;
    this.rootObjects.setBeforeClearShadowCastersHook(this.handleSceneObjectsCleared);
  }

  private findObjectRow(objectId: number): SceneObjectRecord | undefined {
    const root = this.rootObjects.getByObjectId(objectId);
    if (root !== undefined) return root;
    for (const src of this.sceneSources.values()) {
      const row = src.internalObjects.getByObjectId(objectId);
      if (row !== undefined) return row;
    }
    return undefined;
  }

  attachSceneSource(source: import('@forgeax/engine-shader/kernel-frame').KernelSceneSource): void {
    source.internalObjects.setBeforeClearShadowCastersHook(this.handleSceneObjectsCleared);
  }

  markSkinPoseDirty(): void {
    this.skinPoseDirty = true;
  }

  runPartitionWrite(writer: SceneDeltaWriter, write: (w: SceneDeltaWriter) => void): void {
    writer.onInstanceBatch = this.trackInstanceBatch;
    try {
      write(writer);
    } finally {
      writer.onInstanceBatch = undefined;
    }
    if (writer.hasSlabPoseChanges) this.skinPoseDirty = true;
  }

  capturePendingBounds(opt: KernelStandardFrameInput['virtualShadowMap']) {
    const skinPoseDirty = this.skinPoseDirty;
    this.skinPoseDirty = false;
    if (skinPoseDirty) this.rootObjects.recordSkinnedShadowChanges();
    const counts = this.casterCounts;
    counts.staticCasterCount = this.rootObjects.staticShadowCasters;
    counts.dynamicCasterCount = this.rootObjects.dynamicShadowCasters;
    for (const src of this.sceneSources.values()) {
      const objects = src.internalObjects;
      if (skinPoseDirty) objects.recordSkinnedShadowChanges();
      counts.staticCasterCount += objects.staticShadowCasters;
      counts.dynamicCasterCount += objects.dynamicShadowCasters;
      this.rootObjects.consumeShadowChanges(objects);
    }
    this.getVsm()?.captureRootShadowBounds(opt, this.rootObjects);
    return counts;
  }
}

export function bindStandardSlotSubsystems(
  slots: import('../graph/render-plugin-host.js').RenderPluginSlotRegistry,
  host: Parameters<
    import('@forgeax/engine-shader/feature-vsm').RendererVirtualShadowMapState['bindHost']
  >[0] &
    Parameters<
      import('@forgeax/engine-shader/feature-cluster-lod').RendererClusterLodState['bindHost']
    >[0] & {
      readonly sceneSources: ReadonlyMap<
        string,
        import('@forgeax/engine-shader/kernel-frame').KernelSceneSource
      >;
    },
  kernel: import('../contract.js').RenderKernelExecutionTarget,
  assets: KernelAssetApi,
): {
  clusterLod?:
    | import('@forgeax/engine-shader/feature-cluster-lod').RendererClusterLodState
    | undefined;
  vis?: import('@forgeax/engine-shader/feature-vis-buffer').VisibilityBufferController | undefined;
  vsm?: import('@forgeax/engine-shader/feature-vsm').RendererVirtualShadowMapState | undefined;
  readonly shadowBounds: StandardShadowBoundsCoordinator;
} {
  const subs: {
    clusterLod?:
      | import('@forgeax/engine-shader/feature-cluster-lod').RendererClusterLodState
      | undefined;
    vis?:
      | import('@forgeax/engine-shader/feature-vis-buffer').VisibilityBufferController
      | undefined;
    vsm?: import('@forgeax/engine-shader/feature-vsm').RendererVirtualShadowMapState | undefined;
    shadowBounds: StandardShadowBoundsCoordinator;
  } = {
    shadowBounds: undefined as unknown as StandardShadowBoundsCoordinator,
  };
  subs.shadowBounds = new StandardShadowBoundsCoordinator(
    host.objects,
    host.sceneSources,
    () => subs.vsm,
  );
  slots.onSlotRegistered('cluster-lod', () => {
    if (subs.clusterLod !== undefined) return;
    const s = slots.get('cluster-lod')?.createRendererState?.(kernel, assets, host.supportsGpu);
    if (s === undefined) return;
    s.bindHost(host);
    subs.clusterLod = s;
  });
  slots.onSlotRegistered('vis-buffer', () => {
    subs.vis ??= slots.get('vis-buffer')?.createController?.(kernel, assets);
  });
  slots.onSlotRegistered('vsm', () => {
    if (subs.vsm !== undefined) return;
    const s = slots.get('vsm')?.createRendererState?.(kernel, assets);
    if (s === undefined) return;
    s.bindHost(host, false);
    subs.vsm = s;
  });
  return subs;
}

export function resolveEffectiveHasTransparent(
  camera: KernelStandardCameraInput,
  sceneHasTransparent: boolean,
): boolean {
  return camera.skipTransparent === true ? false : sceneHasTransparent;
}

export function hasActiveFeatureName(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  name: string,
): boolean {
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && f.name === name) return true;
  }
  return false;
}

export function hasAnyFeatureName(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  name: string,
): boolean {
  for (let i = 0; i < features.length; i++) {
    if (features[i]?.name === name) return true;
  }
  return false;
}

export function hasTemporalNamedFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  for (let i = 0; i < features.length; i++) {
    const name = features[i]?.name;
    if (
      name !== undefined &&
      (name.includes('taa') ||
        name.includes('temporalUpscaler') ||
        name.includes('temporal-upscaler'))
    )
      return true;
  }
  return false;
}

export function hasShadowCastingLight(
  lights: readonly KernelStandardLightInput[] | undefined,
): boolean {
  if (lights === undefined) return false;
  for (let i = 0; i < lights.length; i++) {
    if (isSceneShadowCaster(lights[i] as KernelStandardLightInput)) return true;
  }
  return false;
}

export function unavailableVsmPlan(stage: 'prepare' | 'record'): Result<never, KernelError> {
  if (stage === 'record')
    return kernelErr(
      'kernel-backend-runtime-error',
      'VirtualShadowMap',
      'a current shadow plan',
      'The shadow plan was withdrawn during recording.',
    );
  return kernelErr(
    'kernel-capability-unsupported',
    'VirtualShadowMap',
    'a supported directional VSM configuration',
    'resource-allocation-failed',
  );
}

// Only the standard renderer has committed to the built-in resolver.
// Controller and bridge consumers can replace it after preparing their plan.
export function prepareStandardVsmRasterPrograms(
  vsm: KernelStandardPipelineFrame['virtualShadowMapPlan'],
): boolean {
  if (!vsm?.active) return true;
  if (!isVirtualShadowMapPlanCurrent(vsm)) return false;
  let previousKey: string | undefined;
  for (let i = 0; i < vsm.regularDraws.length; i++) {
    const layout = vsm.regularDraws[i]?.rasterLayout;
    if (!layout || layout.key === previousKey) continue;
    if (vsm.shaders.resolveRasterShader(layout) === 0) return false;
    previousKey = layout.key;
  }
  // A resolver can synchronously prepare a different view on the same controller.
  return isVirtualShadowMapPlanCurrent(vsm);
}

export interface MutableCloudShadowScratch {
  texture: TextureId;
  readonly origin: [number, number, number];
  readonly right: [number, number, number];
  readonly up: [number, number, number];
  readonly directionToLight: [number, number, number];
  extentMeters: number;
  depthMeters: number;
  strength: number;
  second?: KernelStandardCloudShadow;
  secondScratch?: MutableCloudShadowScratch;
}

export function createCloudShadowScratch(): MutableCloudShadowScratch {
  return {
    texture: 0 as TextureId,
    origin: [0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    directionToLight: [0, 1, 0],
    extentMeters: 0,
    depthMeters: 0,
    strength: 0,
  };
}

export function copyCloudShadowInto(
  dst: MutableCloudShadowScratch,
  src: KernelStandardCloudShadow,
): KernelStandardCloudShadow {
  dst.texture = src.texture;
  dst.origin[0] = src.origin[0];
  dst.origin[1] = src.origin[1];
  dst.origin[2] = src.origin[2];
  dst.right[0] = src.right[0];
  dst.right[1] = src.right[1];
  dst.right[2] = src.right[2];
  dst.up[0] = src.up[0];
  dst.up[1] = src.up[1];
  dst.up[2] = src.up[2];
  dst.directionToLight[0] = src.directionToLight[0];
  dst.directionToLight[1] = src.directionToLight[1];
  dst.directionToLight[2] = src.directionToLight[2];
  dst.extentMeters = src.extentMeters;
  dst.depthMeters = src.depthMeters;
  dst.strength = src.strength;
  if (src.second !== undefined) {
    dst.secondScratch ??= createCloudShadowScratch();
    dst.second = copyCloudShadowInto(dst.secondScratch, src.second);
  } else if (dst.second !== undefined) {
    delete dst.second;
  }
  return dst;
}

/** Lanes 356 to 371 of the view uniform: pack cloud shadow parameters (or zero strength). */
export function packCloudShadowInto(
  f: Float32Array,
  shadow: KernelStandardCloudShadow | undefined,
  translation?: readonly [number, number, number],
): void {
  if (shadow === undefined) {
    // A zero strength is what the shader tests; the bound map is then never read.
    f.fill(0, 356, 372);
    return;
  }
  const tx = translation?.[0] ?? 0;
  const ty = translation?.[1] ?? 0;
  const tz = translation?.[2] ?? 0;
  f[356] = shadow.origin[0] + tx;
  f[357] = shadow.origin[1] + ty;
  f[358] = shadow.origin[2] + tz;
  f[359] = shadow.extentMeters;
  const second = shadow.second;
  if (second) {
    f.set(shadow.directionToLight, 360);
    f[363] = shadow.strength;
    f[364] = second.origin[0] + tx;
    f[365] = second.origin[1] + ty;
    f[366] = second.origin[2] + tz;
    f[367] = second.extentMeters;
    f.set(second.directionToLight, 368);
    f[371] = second.strength;
  } else {
    f.set(shadow.right, 360);
    f[363] = shadow.depthMeters;
    f.set(shadow.up, 364);
    f[367] = shadow.strength;
    f.set(shadow.directionToLight, 368);
    f[371] = 0;
  }
}

export function isExternalTransparentView(input: object): boolean {
  return (
    'hasTransparent' in input &&
    (input as { readonly hasTransparent?: boolean | undefined }).hasTransparent === true
  );
}

export function emitStandardPostMipGens(args: {
  readonly rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<
    infer R,
    KernelError
  >
    ? R
    : never;
  readonly ids: readonly TextureId[] | undefined;
  readonly prefilters: readonly PlanarPrefilterMipGenDesc[] | undefined;
  readonly hdrFormat: GPUTextureFormat;
  readonly postSampler: SamplerId;
  readonly assets: KernelAssetApi;
  readonly planarPrefilterShaders: Map<GPUTextureFormat, ShaderProgramId>;
  readonly planarSlot:
    | {
        readonly createMipDownsampleShader?:
          | ((
              assets: KernelAssetApi,
              fmt: GPUTextureFormat,
            ) => Result<ShaderProgramId, KernelError>)
          | undefined;
        readonly recordPrefilterMipPasses?:
          | ((
              rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<
                infer R,
                KernelError
              >
                ? R
                : never,
              shaderId: ShaderProgramId,
              sampler: SamplerId,
              desc: PlanarPrefilterMipGenDesc,
            ) => void)
          | undefined;
      }
    | undefined;
}): void {
  const {
    rec,
    ids,
    prefilters,
    hdrFormat,
    postSampler,
    assets,
    planarPrefilterShaders,
    planarSlot,
  } = args;
  if (ids !== undefined) {
    for (let i = 0; i < ids.length; i++) rec.generateMips(ids[i] as TextureId);
  }
  if (prefilters === undefined || prefilters.length === 0) return;
  if (
    planarSlot?.createMipDownsampleShader === undefined ||
    planarSlot.recordPrefilterMipPasses === undefined
  ) {
    for (let i = 0; i < prefilters.length; i++) {
      const desc = prefilters[i] as PlanarPrefilterMipGenDesc;
      if (desc.mipLevelCount > 1) rec.generateMips(desc.textureId);
    }
    return;
  }
  for (let i = 0; i < prefilters.length; i++) {
    const desc = prefilters[i] as PlanarPrefilterMipGenDesc;
    if (desc.mipLevelCount <= 1) continue;
    const fmt = desc.format ?? hdrFormat;
    let shaderId = planarPrefilterShaders.get(fmt);
    if (shaderId === undefined) {
      const created = planarSlot.createMipDownsampleShader(assets, fmt);
      if (!created.ok) {
        rec.generateMips(desc.textureId);
        continue;
      }
      shaderId = created.value;
      planarPrefilterShaders.set(fmt, shaderId);
    }
    planarSlot.recordPrefilterMipPasses(rec, shaderId, postSampler, desc);
  }
}
