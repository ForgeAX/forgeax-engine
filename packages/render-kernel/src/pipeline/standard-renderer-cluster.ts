// Internal cluster lighting, and fallback draw selection helpers
// extracted from standard-renderer-passes.ts.

import type {
  ForwardDirectionalShadowRouteAShaders,
  ForwardScreenDataShaders,
  KernelDeferredSsrShaders,
  KernelScreenAoShaders,
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelUniformFallbackDraw,
  KernelViewUniform,
  OpaqueFogShaderCache,
} from '@forgeax/engine-shader/kernel-frame';
import {
  destroyShaderIdRecord,
  type KernelDepthPyramidShaders,
} from '@forgeax/engine-shader/kernel-frame';
import { TEXTURE_FORMAT_RGBA32_UINT, type TextureFormatCode } from '../dynamic-texture.js';
import { err, type KernelError, ok, type Result } from '../errors.js';
import type { DynamicTextureId, ShaderProgramId } from '../handles.js';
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
  private uploadError: KernelError | undefined;
  private volumeGrid: KernelClusterFallbackTextureMeta | undefined;
  get volumeLightGrid() {
    return this.volumeGrid;
  }

  /** Material passes with a private layout read the existing sampled grid
   * on all backends. Uniform Forward reuses the same upload on this view. */
  prepareVolumeGrid(
    requested: boolean,
    lights: readonly KernelStandardLightInput[],
    spotSlots: readonly { readonly lightIndex: number; readonly slot: number }[] | undefined,
    view: KernelViewUniform,
  ): Result<void, KernelError> {
    this.volumeGrid = undefined;
    if (!requested) {
      if (this.host.supportsScene4Bgl && this.fallbackClusterTexId !== undefined)
        this.releaseTexture();
      return ok(undefined);
    }
    const table = this.uploadFallbackTexture(lights, spotSlots, view, true);
    if (this.uploadError) return err(this.uploadError);
    this.volumeGrid = table;
    return ok(undefined);
  }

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
    view?: KernelViewUniform,
    includeVolumes = false,
  ): KernelClusterFallbackTextureMeta {
    this.uploadError = undefined;
    const active = this.clusterLighting.getStats().active || includeVolumes;
    if (!active && this.fallbackClusterTexId !== undefined && this.fallbackClusterZeroSeeded) {
      this.lastFallbackClusterWriteBytes = 0;
      return this.clusterLighting.getFallbackTextureMeta();
    }
    const meta = this.clusterLighting.packFallbackTexture(
      lights,
      spotShadowSlots,
      view,
      includeVolumes,
    );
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
        this.uploadError = created.error;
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
    const uploaded = this.host.assets.uploadDynamicTexture(
      this.fallbackClusterTexId,
      rev,
      KERNEL_CLUSTER_TEXTURE_WIDTH,
      allocRows,
      bytes,
    );
    if (!uploaded.ok) {
      this.uploadError = uploaded.error;
      this.lastFallbackClusterWriteBytes = 0;
      this.lastFallbackClusterLen = -1;
      return { ...meta, active: false };
    }
    if (this.lastFallbackClusterBytes.byteLength < bytes.byteLength) {
      this.lastFallbackClusterBytes = new Uint8Array(bytes.byteLength);
    }
    this.lastFallbackClusterBytes.set(bytes, 0);
    this.lastFallbackClusterLen = bytes.byteLength;
    this.lastFallbackClusterWriteBytes = bytes.byteLength;
    this.fallbackClusterZeroSeeded = !active;
    return meta;
  }

  updateForFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
  ): Uint32Array | undefined {
    const hasPlanar = input.planarCaptures !== undefined && input.planarCaptures.length > 0;
    this.clusterLighting.build(
      input.lights,
      input.camera,
      width,
      height,
      input.maxLocalLights,
      input.clusterGrid,
      hasPlanar && this.host.supportsScene4Bgl,
    );
    return this.host.supportsScene4Bgl ? this.clusterLighting.getStorageWords() : undefined;
  }

  dispose(): void {
    this.releaseTexture();
    this.volumeGrid = undefined;
  }

  private releaseTexture(): void {
    if (this.fallbackClusterTexId !== undefined) {
      this.host.assets.destroyDynamicTexture(this.fallbackClusterTexId);
      this.fallbackClusterTexId = undefined;
    }
    this.fallbackClusterZeroSeeded = false;
    this.lastFallbackClusterLen = -1;
    this.fallbackClusterAllocatedRows = 0;
    this.lastFallbackClusterBytes = new Uint8Array(0);
  }
}

function hasFallbackDrawDepthBias(rawDraw: KernelUniformFallbackDraw): boolean {
  return (
    (rawDraw.depthBias !== undefined && rawDraw.depthBias !== 0) ||
    (rawDraw.depthBiasSlopeScale !== undefined && rawDraw.depthBiasSlopeScale !== 0) ||
    (rawDraw.depthBiasClamp !== undefined && rawDraw.depthBiasClamp !== 0)
  );
}

function fallbackDrawDepth(
  draw: KernelUniformFallbackDraw,
  isOrtho: boolean,
  vp2: number,
  vp6: number,
  vp10: number,
  vp14: number,
  camX: number,
  camY: number,
  camZ: number,
): number {
  const wm = draw.worldMatrix;
  if (isOrtho) {
    return (
      1 - (vp2 * (wm[12] as number) + vp6 * (wm[13] as number) + vp10 * (wm[14] as number) + vp14)
    );
  }
  return quantizeDistSqU16(
    (wm[12] as number) - camX,
    (wm[13] as number) - camY,
    (wm[14] as number) - camZ,
  );
}

function opaqueDrawComesBefore(
  a: KernelUniformFallbackDraw,
  aDepth: number,
  b: KernelUniformFallbackDraw,
  bDepth: number,
): boolean {
  const aWrite = a.depthWrite === false ? 1 : 0;
  const bWrite = b.depthWrite === false ? 1 : 0;
  if (aWrite !== bWrite) return aWrite < bWrite;
  const aMasked = a.masked === true ? 1 : 0;
  const bMasked = b.masked === true ? 1 : 0;
  if (aMasked !== bMasked) return aMasked < bMasked;
  if (aDepth !== bDepth) return aDepth < bDepth;
  return (a.entityOrder ?? 0) < (b.entityOrder ?? 0);
}

function transparentDrawComesBefore(
  a: KernelUniformFallbackDraw,
  aDepth: number,
  b: KernelUniformFallbackDraw,
  bDepth: number,
): boolean {
  if (aDepth !== bDepth) return aDepth > bDepth;
  return (a.entityOrder ?? 0) < (b.entityOrder ?? 0);
}

function sortFallbackDrawsInPlace(
  list: KernelUniformFallbackDraw[],
  opaque: boolean,
  isOrtho: boolean,
  vp2: number,
  vp6: number,
  vp10: number,
  vp14: number,
  camX: number,
  camY: number,
  camZ: number,
): void {
  const len = list.length;
  if (len <= 1) return;
  if (len <= 64) {
    // Stable zero-allocation insertion sort avoids TimSort temp arrays and comparator closures.
    for (let i = 1; i < len; i++) {
      const cur = list[i] as KernelUniformFallbackDraw;
      const curDepth = fallbackDrawDepth(cur, isOrtho, vp2, vp6, vp10, vp14, camX, camY, camZ);
      let j = i - 1;
      while (j >= 0) {
        const prev = list[j] as KernelUniformFallbackDraw;
        const prevDepth = fallbackDrawDepth(prev, isOrtho, vp2, vp6, vp10, vp14, camX, camY, camZ);
        const before = opaque
          ? opaqueDrawComesBefore(cur, curDepth, prev, prevDepth)
          : transparentDrawComesBefore(cur, curDepth, prev, prevDepth);
        if (!before) break;
        list[j + 1] = prev;
        j -= 1;
      }
      list[j + 1] = cur;
    }
    return;
  }
  list.sort((a, b) => {
    const aDepth = fallbackDrawDepth(a, isOrtho, vp2, vp6, vp10, vp14, camX, camY, camZ);
    const bDepth = fallbackDrawDepth(b, isOrtho, vp2, vp6, vp10, vp14, camX, camY, camZ);
    if (opaque) {
      const aWrite = a.depthWrite === false ? 1 : 0;
      const bWrite = b.depthWrite === false ? 1 : 0;
      if (aWrite !== bWrite) return aWrite - bWrite;
      const aMasked = a.masked === true ? 1 : 0;
      const bMasked = b.masked === true ? 1 : 0;
      if (aMasked !== bMasked) return aMasked - bMasked;
      return aDepth - bDepth || (a.entityOrder ?? 0) - (b.entityOrder ?? 0);
    }
    return bDepth - aDepth || (a.entityOrder ?? 0) - (b.entityOrder ?? 0);
  });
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
  for (let i = 0; i < draws.length; i++) {
    const rawDraw = draws[i] as KernelUniformFallbackDraw;
    if (((rawDraw.layerMask ?? 0xffff_ffff) & mask) === 0) continue;
    const hasBias = hasFallbackDrawDepthBias(rawDraw);
    const draw =
      hasBias && rawDraw.depthBiasShaderId === undefined
        ? { ...rawDraw, depthBiasShaderId: getBiasedShader(rawDraw) }
        : rawDraw;
    if (draw.transparent) transparent.push(draw);
    else visible.push(draw);
  }
  const camPos = camera.position;
  const camX = camPos[0];
  const camY = camPos[1];
  const camZ = camPos[2];
  const proj = camera.proj;
  const isOrtho =
    camera.projection === 'orthographic' ||
    (proj !== undefined && Math.abs((proj[15] ?? 0) - 1) < 1e-4 && Math.abs(proj[11] ?? -1) < 1e-4);
  const vp = camera.viewProj;
  const vp2 = vp[2] ?? 0;
  const vp6 = vp[6] ?? 0;
  const vp10 = vp[10] ?? 0;
  const vp14 = vp[14] ?? 0;
  sortFallbackDrawsInPlace(visible, true, isOrtho, vp2, vp6, vp10, vp14, camX, camY, camZ);
  sortFallbackDrawsInPlace(transparent, false, isOrtho, vp2, vp6, vp10, vp14, camX, camY, camZ);
  for (let i = 0; i < transparent.length; i++) {
    visible.push(transparent[i] as KernelUniformFallbackDraw);
  }
}

export function disposeStandardPassShaderCaches(args: {
  readonly assets: StandardRendererPassHost['assets'];
  readonly formatMatchedShaders: Map<string, ShaderProgramId>;
  readonly forwardShadowPunctualShaders: Map<string, ShaderProgramId>;
  readonly deferredVisibleSurfaceShaders: Readonly<Record<string, ShaderProgramId>> | undefined;
  readonly deferredVisibleSurfaceSssShaders: Readonly<Record<string, ShaderProgramId>> | undefined;
  readonly screenAoShaders: KernelScreenAoShaders | undefined;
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
  args.screenAoShaders?.dispose();
  if (args.depthPyramidShaders !== undefined) {
    if (args.depthPyramidShaders.dispose !== undefined) {
      args.depthPyramidShaders.dispose();
    } else {
      destroyShaderIdRecord((id) => assets.destroyShaderProgram(id), args.depthPyramidShaders);
    }
  }
  if (args.deferredSsrShaders !== undefined) {
    destroyShaderIdRecord((id) => assets.destroyShaderProgram(id), args.deferredSsrShaders);
  }
  args.forwardRouteAShaders?.dispose();
  args.forwardRouteBShaders?.dispose();
  args.opaqueFogShaders?.dispose();
}
