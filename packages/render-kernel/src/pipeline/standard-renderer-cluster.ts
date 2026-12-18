// Internal cluster lighting, fallback draw selection, and pipelined cull helpers
// extracted from standard-renderer-passes.ts.

import type {
  ForwardDirectionalShadowRouteAShaders,
  ForwardScreenDataShaders,
  KernelDeferredSsrShaders,
  KernelHdrpAoShaders,
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardPlanarCaptureInput,
  KernelUniformFallbackDraw,
  OpaqueFogShaderCache,
} from '@forgeax/engine-shader/kernel-srp';
import {
  destroyKernelDepthPyramidShaders,
  destroyShaderIdRecord,
  type KernelDepthPyramidShaders,
} from '@forgeax/engine-shader/kernel-srp';
import { CULL_FLAG_INCLUDE_SHADOW_ONLY, type KernelCullParams } from '../contract.js';
import { TEXTURE_FORMAT_RGBA32_UINT, type TextureFormatCode } from '../dynamic-texture.js';
import type { CullId, DynamicTextureId, ShaderProgramId } from '../handles.js';
import type { SceneDeltaWriter } from '../scene-delta.js';
import { quantizeDistSqU16 } from '../scene-objects.js';
import {
  KERNEL_CLUSTER_TEXTURE_WIDTH,
  type KernelClusterFallbackTextureMeta,
  KernelClusterLightingBuilder,
  type KernelClusterLightingStats,
} from './cluster-lighting.js';
import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';

export class StandardClusterLightingController {
  private readonly host: StandardRendererPassHost;
  private readonly clusterLighting = new KernelClusterLightingBuilder();
  private lastClusterStorageWords = new Uint32Array(0);
  private lastClusterStorageLen = -1;
  private readonly zeroClusterStorageWords = new Uint32Array(16);
  private fallbackClusterTexId: DynamicTextureId | undefined;
  private fallbackClusterRevision = 0;
  private fallbackClusterAllocGen = 0;
  private fallbackClusterAllocatedRows = 0;
  private lastFallbackClusterBytes = new Uint8Array(0);
  private lastFallbackClusterLen = -1;
  private lastFallbackClusterWriteBytes = 0;
  private lastFallbackClusterRows = 0;
  private lastFallbackClusterRowBytes = KERNEL_CLUSTER_TEXTURE_WIDTH * 16;
  private fallbackClusterZeroSeeded = false;

  constructor(host: StandardRendererPassHost) {
    this.host = host;
  }

  get fallbackTextureId(): DynamicTextureId | undefined {
    return this.fallbackClusterTexId;
  }

  getStats(): KernelClusterLightingStats {
    return this.clusterLighting.getStats();
  }

  getLastFallbackUpload(): {
    readonly writeBytes: number;
    readonly rows: number;
    readonly rowBytes: number;
    readonly generation: number;
  } {
    return {
      writeBytes: this.lastFallbackClusterWriteBytes,
      rows: this.lastFallbackClusterRows,
      rowBytes: this.lastFallbackClusterRowBytes,
      generation: this.fallbackClusterAllocGen,
    };
  }

  uploadFallbackTexture(
    lights: readonly KernelStandardLightInput[],
    spotShadowSlots?: readonly { readonly lightIndex: number; readonly slot: number }[],
  ): KernelClusterFallbackTextureMeta {
    const active = this.clusterLighting.getStats().active;
    if (!active && this.fallbackClusterTexId !== undefined && this.fallbackClusterZeroSeeded) {
      this.lastFallbackClusterWriteBytes = 0;
      return this.clusterLighting.getFallbackTextureMeta();
    }
    const meta = this.clusterLighting.packFallbackTexture(lights, spotShadowSlots);
    const usedRows = Math.max(1, meta.height);
    const allocRows = Math.max(this.fallbackClusterAllocatedRows, usedRows);
    const rowBytes = KERNEL_CLUSTER_TEXTURE_WIDTH * 16;
    const bytes = this.clusterLighting.getFallbackTextureBytes(allocRows);
    if (!active && allocRows > 1) {
      bytes.fill(0);
    }
    let createdNow = false;
    if (this.fallbackClusterTexId === undefined) {
      const created = this.host.assets.createDynamicTexture({
        width: KERNEL_CLUSTER_TEXTURE_WIDTH,
        height: allocRows,
        format: TEXTURE_FORMAT_RGBA32_UINT as TextureFormatCode,
        label: 'standard-cluster-tables',
      });
      if (!created.ok) {
        this.lastFallbackClusterWriteBytes = 0;
        return { ...meta, active: false };
      }
      this.fallbackClusterTexId = created.value;
      this.fallbackClusterAllocatedRows = allocRows;
      this.fallbackClusterAllocGen += 1;
      createdNow = true;
    } else if (allocRows > this.fallbackClusterAllocatedRows) {
      this.fallbackClusterAllocatedRows = allocRows;
      this.fallbackClusterAllocGen += 1;
    }
    let changed =
      createdNow ||
      (!active && !this.fallbackClusterZeroSeeded) ||
      this.lastFallbackClusterLen !== bytes.byteLength;
    if (!changed) {
      const prevWords = new Uint32Array(
        this.lastFallbackClusterBytes.buffer,
        this.lastFallbackClusterBytes.byteOffset,
        bytes.byteLength >>> 2,
      );
      const nextWords = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
      for (let i = 0; i < nextWords.length; i++) {
        if (prevWords[i] !== nextWords[i]) {
          changed = true;
          break;
        }
      }
    }
    this.lastFallbackClusterRows = allocRows;
    this.lastFallbackClusterRowBytes = rowBytes;
    if (!changed) {
      this.fallbackClusterZeroSeeded = !active;
      this.lastFallbackClusterWriteBytes = 0;
      return meta;
    }
    const rev = ++this.fallbackClusterRevision;
    this.host.assets.uploadDynamicTexture(
      this.fallbackClusterTexId,
      rev,
      KERNEL_CLUSTER_TEXTURE_WIDTH,
      allocRows,
      bytes,
    );
    if (this.lastFallbackClusterBytes.byteLength < bytes.byteLength) {
      this.lastFallbackClusterBytes = new Uint8Array(bytes.byteLength);
    }
    this.lastFallbackClusterBytes.set(bytes, 0);
    this.lastFallbackClusterLen = bytes.byteLength;
    this.lastFallbackClusterWriteBytes = bytes.byteLength;
    this.fallbackClusterZeroSeeded = !active;
    return meta;
  }

  private commitCachedClusterWords(words: Uint32Array): void {
    if (this.lastClusterStorageWords.length < words.length) {
      this.lastClusterStorageWords = new Uint32Array(words.length);
    }
    this.lastClusterStorageWords.set(words, 0);
    this.lastClusterStorageLen = words.length;
  }

  private hasClusterWordsChanged(words: Uint32Array): boolean {
    if (this.lastClusterStorageLen !== words.length) return true;
    for (let i = 0; i < words.length; i++) {
      if (this.lastClusterStorageWords[i] !== words[i]) return true;
    }
    return false;
  }

  updateForFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    stagedWriter?: SceneDeltaWriter,
  ): (() => void) | undefined {
    const hasPlanar = input.planarCaptures !== undefined && input.planarCaptures.length > 0;
    const stats = this.clusterLighting.build(
      input.lights,
      input.camera,
      width,
      height,
      input.maxLocalLights,
      input.clusterGrid,
    );
    if (!this.host.supportsScene4Bgl) return undefined;
    // Planar reflection cameras share the main pass's single mesh-scene bind group;
    // disable main-view froxel culling when a small-light planar capture is active
    // so reflected surfaces evaluate the exact same lights.
    const words =
      hasPlanar && stats.admittedLocalLights <= 32
        ? this.zeroClusterStorageWords
        : this.clusterLighting.getStorageWords();
    if (!this.hasClusterWordsChanged(words)) return undefined;
    if (stagedWriter !== undefined) {
      stagedWriter.setClusterData(words);
      return () => this.commitCachedClusterWords(words);
    }
    if (!this.host.kernel.beginSceneDelta || !this.host.kernel.commitSceneDelta) return undefined;
    const retry = this.host.publication.retry(this.host.kernel);
    if (retry && !retry.ok) return undefined;
    const writer = this.host.kernel.beginSceneDelta();
    this.host.publication.begin(writer, input.elapsedSeconds, input.deltaSeconds);
    writer.setClusterData(words);
    const res = this.host.kernel.commitSceneDelta(writer);
    if (!res.ok) {
      this.host.publication.reject(writer);
      return undefined;
    }
    this.host.publication.accept(writer);
    this.commitCachedClusterWords(words);
    return undefined;
  }

  dispose(): void {
    if (this.fallbackClusterTexId !== undefined) {
      this.host.assets.destroyDynamicTexture(this.fallbackClusterTexId);
      this.fallbackClusterTexId = undefined;
    }
    this.lastClusterStorageWords = new Uint32Array(0);
    this.lastClusterStorageLen = -1;
    this.fallbackClusterZeroSeeded = false;
    this.lastFallbackClusterLen = -1;
  }
}

function hasFallbackDrawDepthBias(rawDraw: KernelUniformFallbackDraw): boolean {
  return (
    (rawDraw.depthBias !== undefined && rawDraw.depthBias !== 0) ||
    (rawDraw.depthBiasSlopeScale !== undefined && rawDraw.depthBiasSlopeScale !== 0) ||
    (rawDraw.depthBiasClamp !== undefined && rawDraw.depthBiasClamp !== 0)
  );
}

function compareOpaqueFallbackDraws(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
  depth: (draw: KernelUniformFallbackDraw) => number,
): number {
  const aWrite = a.depthWrite === false ? 1 : 0;
  const bWrite = b.depthWrite === false ? 1 : 0;
  if (aWrite !== bWrite) return aWrite - bWrite;
  const aMasked = a.masked === true ? 1 : 0;
  const bMasked = b.masked === true ? 1 : 0;
  if (aMasked !== bMasked) return aMasked - bMasked;
  return depth(a) - depth(b) || (a.entityOrder ?? 0) - (b.entityOrder ?? 0);
}

export function selectStandardFallbackDraws(
  draws: readonly KernelUniformFallbackDraw[],
  camera: KernelStandardCameraInput,
  visible: KernelUniformFallbackDraw[],
  transparent: KernelUniformFallbackDraw[],
  getBiasedShader: (draw: KernelUniformFallbackDraw) => ShaderProgramId,
): void {
  visible.length = 0;
  transparent.length = 0;
  const mask = camera.cullMask ?? 0xffff_ffff;
  for (const rawDraw of draws) {
    if (((rawDraw.layerMask ?? 0xffff_ffff) & mask) === 0) continue;
    const hasBias = hasFallbackDrawDepthBias(rawDraw);
    const draw =
      hasBias && rawDraw.depthBiasShaderId === undefined
        ? { ...rawDraw, depthBiasShaderId: getBiasedShader(rawDraw) }
        : rawDraw;
    (draw.transparent ? transparent : visible).push(draw);
  }
  const [x, y, z] = camera.position;
  const isOrtho =
    camera.projection === 'orthographic' ||
    (camera.proj !== undefined &&
      Math.abs((camera.proj[15] ?? 0) - 1) < 1e-4 &&
      Math.abs(camera.proj[11] ?? -1) < 1e-4);
  const vp = camera.viewProj;
  const depth = isOrtho
    ? (draw: KernelUniformFallbackDraw) =>
        1 -
        ((vp[2] ?? 0) * (draw.worldMatrix[12] as number) +
          (vp[6] ?? 0) * (draw.worldMatrix[13] as number) +
          (vp[10] ?? 0) * (draw.worldMatrix[14] as number) +
          (vp[14] ?? 0))
    : (draw: KernelUniformFallbackDraw) =>
        quantizeDistSqU16(
          (draw.worldMatrix[12] as number) - x,
          (draw.worldMatrix[13] as number) - y,
          (draw.worldMatrix[14] as number) - z,
        );
  if (visible.length > 1) {
    visible.sort((a, b) => compareOpaqueFallbackDraws(a, b, depth));
  }
  transparent.sort((a, b) => depth(b) - depth(a) || (a.entityOrder ?? 0) - (b.entityOrder ?? 0));
  for (const draw of transparent) visible.push(draw);
}

export function buildStandardPipelinedCulls(args: {
  readonly supportsScene4Bgl: boolean;
  readonly renderShadowPass: boolean;
  readonly cascadeCount: number;
  readonly cascadeCullVps: readonly Float32Array[];
  readonly cascadeCamPositions: readonly (readonly [number, number, number])[];
  readonly cascadeLayerMasks: Uint32Array;
  readonly camera: KernelStandardCameraInput;
  readonly skip4Bgl: boolean;
  readonly planarCaptures: readonly KernelStandardPlanarCaptureInput[] | undefined;
}): {
  readonly culls: readonly KernelCullParams[];
  readonly mainCullId: CullId;
  readonly shadowCullIds: readonly CullId[];
  readonly planarCullIds: readonly CullId[];
} {
  if (!args.supportsScene4Bgl || args.skip4Bgl) {
    return { culls: [], mainCullId: 1 as CullId, shadowCullIds: [], planarCullIds: [] };
  }
  const culls: KernelCullParams[] = [];
  const shadowCullIds: CullId[] = [];
  if (args.renderShadowPass) {
    for (let c = 0; c < args.cascadeCount; c++) {
      culls.push({
        viewProj: args.cascadeCullVps[c] as Float32Array,
        cameraPos: args.cascadeCamPositions[c] as readonly [number, number, number],
        layerMask: args.cascadeLayerMasks[c] ?? 0xffff_ffff,
        flags: CULL_FLAG_INCLUDE_SHADOW_ONLY,
      });
      shadowCullIds.push((c + 1) as CullId);
    }
  }
  const planarCullIds: CullId[] = [];
  if (args.planarCaptures !== undefined && args.planarCaptures.length > 0) {
    for (let i = 0; i < args.planarCaptures.length; i++) {
      const cap = args.planarCaptures[i] as KernelStandardPlanarCaptureInput;
      culls.push({
        viewProj: cap.camera.viewProj,
        cameraPos: cap.camera.position,
        layerMask: cap.camera.cullMask ?? 0xffff_ffff,
        flags: 0,
      });
      planarCullIds.push(culls.length as CullId);
    }
  }
  const mainCullId = (culls.length + 1) as CullId;
  culls.push({
    viewProj: args.camera.viewProj,
    cameraPos: args.camera.position,
    layerMask: args.camera.cullMask ?? 0xffff_ffff,
    flags: 0,
  });
  return { culls, mainCullId, shadowCullIds, planarCullIds };
}

export function disposeStandardPassShaderCaches(args: {
  readonly assets: StandardRendererPassHost['assets'];
  readonly formatMatchedShaders: Map<string, ShaderProgramId>;
  readonly forwardShadowPunctualShaders: Map<string, ShaderProgramId>;
  readonly deferredVisibleSurfaceShaders: Readonly<Record<string, ShaderProgramId>> | undefined;
  readonly deferredVisibleSurfaceSssShaders: Readonly<Record<string, ShaderProgramId>> | undefined;
  readonly hdrpAoShaders: KernelHdrpAoShaders | undefined;
  readonly depthPyramidShaders: KernelDepthPyramidShaders | undefined;
  readonly deferredSsrShaders: KernelDeferredSsrShaders | undefined;
  readonly forwardRouteAShaders: ForwardDirectionalShadowRouteAShaders | undefined;
  readonly forwardRouteBShaders: ForwardScreenDataShaders | undefined;
  readonly opaqueFogShaders: OpaqueFogShaderCache | undefined;
}): void {
  const { assets } = args;
  for (const fs of args.formatMatchedShaders.values()) assets.destroyShaderProgram(fs);
  args.formatMatchedShaders.clear();
  for (const ps of args.forwardShadowPunctualShaders.values()) {
    assets.destroyShaderProgram(ps);
  }
  args.forwardShadowPunctualShaders.clear();
  if (args.deferredVisibleSurfaceShaders !== undefined) {
    for (const id of Object.values(args.deferredVisibleSurfaceShaders)) {
      if (id !== 0) assets.destroyShaderProgram(id);
    }
  }
  if (args.deferredVisibleSurfaceSssShaders !== undefined) {
    for (const id of Object.values(args.deferredVisibleSurfaceSssShaders)) {
      if (id !== 0) assets.destroyShaderProgram(id);
    }
  }
  args.hdrpAoShaders?.dispose();
  if (args.depthPyramidShaders !== undefined) {
    if (args.depthPyramidShaders.dispose !== undefined) {
      args.depthPyramidShaders.dispose();
    } else {
      destroyKernelDepthPyramidShaders(assets, args.depthPyramidShaders);
    }
  }
  if (args.deferredSsrShaders !== undefined) {
    destroyShaderIdRecord((id) => assets.destroyShaderProgram(id), args.deferredSsrShaders);
  }
  args.forwardRouteAShaders?.dispose();
  args.forwardRouteBShaders?.dispose();
  args.opaqueFogShaders?.dispose();
}
