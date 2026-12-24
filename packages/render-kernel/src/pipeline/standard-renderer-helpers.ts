export {
  buildStandardTopologyKey,
  computeMaterialRenderStateBits,
  packMaterialParams,
  packStandardViewTailUniforms,
} from '@forgeax/engine-shader/kernel-srp';

import {
  buildCustomShaderAttachments,
  buildCustomShaderPipelineOptions,
  computeRectShadowMatrixReverseZ,
  computeSpotShadowMatrixReverseZ,
  isDirectionalShadowCaster,
  type KernelCustomDeferredGbufferQueue,
  type KernelResourceKey,
  type KernelStandardCompositeFrameInput,
  type KernelStandardCustomShaderOptions,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardMaterialInput,
  type KernelStandardRenderObjectInput,
  type KernelStandardSceneStats,
  type LumenCustomHitMaterialEntry,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
} from '@forgeax/engine-shader/kernel-srp';
import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  KernelCullParams,
  KernelShaderProgramDesc,
  RenderKernelExecutionTarget,
} from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, type TextureFormatCode } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { CompiledKernelGraphInfo } from '../graph/types.js';
import type { BufferId, DynamicTextureId, ShaderProgramId } from '../handles.js';
import type { SceneDeltaWriter } from '../scene-delta.js';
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

function resolveLazyTemporalShaderId(
  customShaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  registrar: {
    registerCustomShader(
      key: KernelResourceKey,
      code: string,
      options: KernelStandardCustomShaderOptions,
    ): unknown;
  },
  key: KernelResourceKey | undefined,
): ShaderProgramId | undefined {
  const rec = key === undefined ? undefined : customShaders.get(key);
  const variant = rec?.options.temporalVariant;
  if (variant === undefined) return rec?.shaderId;
  if (!customShaders.has(variant.key)) {
    const built = variant.build();
    registrar.registerCustomShader(variant.key, built.code, { ...built.options, lazy: true });
  }
  return customShaders.get(variant.key)?.shaderId;
}

export function upsertCustomSlwDeferredQueue(
  existing: readonly KernelCustomDeferredGbufferQueue[],
  customShaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  registrar: {
    registerCustomShader(
      key: KernelResourceKey,
      code: string,
      options: KernelStandardCustomShaderOptions,
    ): unknown;
  },
  input: KernelStandardMaterialInput,
  fullSssKey: KernelResourceKey | undefined,
): KernelCustomDeferredGbufferQueue[] {
  const gbufKey = input.customDeferredGbufferShaderKey;
  if (gbufKey === undefined) return [...existing];
  const compactKey = input.compactDeferredShaderKey;
  const screenShadowKey = input.customScreenShadowShaderKey;
  const skinned = input.skinned === true;
  const entry = {
    queue: 2550,
    __gbufKey: gbufKey,
    __compactKey: compactKey,
    __fullSssKey: fullSssKey,
    __screenShadowKey: screenShadowKey,
    ...(skinned ? { skinned: true } : {}),
    get shaderId(): ShaderProgramId {
      return customShaders.get(gbufKey)?.shaderId ?? (0 as ShaderProgramId);
    },
    get compactShaderId(): ShaderProgramId | undefined {
      return compactKey === undefined ? undefined : customShaders.get(compactKey)?.shaderId;
    },
    get fullSssShaderId(): ShaderProgramId | undefined {
      return fullSssKey === undefined ? undefined : customShaders.get(fullSssKey)?.shaderId;
    },
    get screenShadowShaderId(): ShaderProgramId | undefined {
      return screenShadowKey === undefined
        ? undefined
        : customShaders.get(screenShadowKey)?.shaderId;
    },
    temporal: {
      get shaderId(): ShaderProgramId {
        return (
          resolveLazyTemporalShaderId(customShaders, registrar, gbufKey) ?? (0 as ShaderProgramId)
        );
      },
      get compactShaderId(): ShaderProgramId | undefined {
        return resolveLazyTemporalShaderId(customShaders, registrar, compactKey);
      },
      get fullSssShaderId(): ShaderProgramId | undefined {
        return resolveLazyTemporalShaderId(customShaders, registrar, fullSssKey);
      },
    },
  } as KernelCustomDeferredGbufferQueue;
  return [...existing.filter((e) => Boolean(e.skinned) !== skinned), entry];
}

export function buildCustomHitEvalMaterials(
  materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>,
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
): readonly LumenCustomHitMaterialEntry[] {
  const out: LumenCustomHitMaterialEntry[] = [];
  const emptyExtra = [] as const;
  for (const mat of materials.values()) {
    const hitKey = mat.input.customRtHitEvalShaderKey;
    const wpoKey = mat.input.customRtWpoDeformShaderKey;
    const hasHit = hitKey !== undefined && shaders.has(hitKey);
    const hasWpo = wpoKey !== undefined && shaders.has(wpoKey);
    if (!hasHit && !hasWpo) continue;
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
        get evalShaderId(): ShaderProgramId {
          return hasHit
            ? (shaders.get(hitKey)?.shaderId ?? (0 as ShaderProgramId))
            : (0 as ShaderProgramId);
        },
        extraBindings,
        ...(hasWpo
          ? {
              get wpoDeformShaderId(): ShaderProgramId {
                return shaders.get(wpoKey)?.shaderId ?? (0 as ShaderProgramId);
              },
            }
          : {}),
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

  begin(): void {
    this.depth += 1;
  }

  settleFrame(ready: boolean, notify: (submitted: boolean) => void): void {
    if (this.depth > 0) {
      this.pendingStatus =
        this.pendingStatus === 'pending-pipelines' || !ready ? 'pending-pipelines' : 'ready';
    } else {
      notify(ready);
    }
  }

  end(ok: boolean, notify: (submitted: boolean) => void): void {
    this.depth = Math.max(0, this.depth - 1);
    if (!ok) {
      this.pendingStatus = undefined;
      notify(false);
    } else if (this.depth === 0 && this.pendingStatus !== undefined) {
      const st = this.pendingStatus;
      this.pendingStatus = undefined;
      notify(st === 'ready');
    }
  }

  abort(notify: (submitted: boolean) => void): void {
    this.depth = 0;
    this.pendingStatus = undefined;
    notify(false);
  }
}
