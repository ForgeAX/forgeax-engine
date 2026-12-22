export {
  buildStandardTopologyKey,
  computeMaterialRenderStateBits,
  packMaterialParams,
  packStandardViewTailUniforms,
} from '@forgeax/engine-shader/kernel-srp';

import {
  buildCustomShaderAttachments,
  buildCustomShaderPipelineOptions,
  type KernelResourceKey,
  type KernelStandardCompositeFrameInput,
  type KernelStandardCustomShaderOptions,
  type KernelStandardSceneStats,
  type LumenCustomHitMaterialEntry,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
} from '@forgeax/engine-shader/kernel-srp';
import type { KernelAssetApi, KernelShaderProgramDesc } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, type TextureFormatCode } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { CompiledKernelGraphInfo } from '../graph/types.js';
import type { BufferId, DynamicTextureId, ShaderProgramId } from '../handles.js';
import { KERNEL_VERTEX_LAYOUT_SKINNED, KERNEL_VERTEX_LAYOUT_STANDARD } from './shaders.js';
import type {
  CachedCustomShaderRecord,
  CachedMaterialRecord,
} from './standard-renderer-resources.js';

export interface StandardUiOverlayUploadState {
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
  const sameSizeExisting = state.texId !== undefined && state.width === w && state.height === h;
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
  const invalidated = !state.active;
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
