// ECS `Outline` component -> `OutlineKernelFeatureHandle` sync for `KernelRenderHost`.
// Extracts selected entities, builds cached position+UV buffers and material cutout parameters,
// packs standard or JFA+1 distance-field uniforms, and drives `FEATURE_OUTLINE` on `KernelRenderGraph`.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import { mat4, vec3 } from '@forgeax/engine-math';
import {
  type BufferId,
  gpuTextureFormatToCode,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  kernelErr,
  kernelMat4Invert,
  kernelMat4Multiply,
  type OutlineKernelDrawItem,
  type OutlineKernelFeatureHandle,
  type OutlineKernelFeatureOptions,
  ok,
  type Result,
  type TextureId,
} from '@forgeax/engine-render-kernel';

const FEATURE_OUTLINE = 'kernel.outline';

import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { type ExtractedKernelWorldView, writePoseMatrixAt } from '../bridge/view-extract.js';
import { Camera } from '../components/camera';
import { MeshFilter, MeshRenderer } from '../components/index.js';
import { Instances } from '../components/instances';
import {
  Outline,
  type OutlineDistanceStyle,
  type OutlineSnapshot,
  resolveOutline,
} from '../components/outline';
import { Visibility, VisibilityStateValue } from '../components/visibility';

const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;

const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;

export interface OutlineHostAdapter {
  readonly assets: KernelAssetApi;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** HDR color format for distance-outline pre-grade pass (`rgba16float` when renderable). */
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Linear-LDR seam format (`standard-ldr-linear`). */
  readonly linearLdrFormat?: GPUTextureFormat | undefined;
  /** Whether `rgba16float` color attachments are renderable on this device. */
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly createOutlineFeature?:
    | ((
        assets: KernelAssetApi,
        options?: OutlineKernelFeatureOptions,
      ) => Result<OutlineKernelFeatureHandle, KernelError>)
    | undefined;
  registerFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  invalidateFeatureGraph(): void;
}

interface CachedOutlineMesh {
  readonly vertexBuf: BufferId;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly isUint32: boolean;
}

function asUint8(data: ArrayBufferView): Uint8Array {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function distanceOutlineReach(width: number, style: OutlineDistanceStyle, height: number): number {
  return (
    (Math.max(width, style.accentWidth) +
      Math.max(style.glowRadius, style.accentGlowRadius) * 1.6) *
      style.focusScale *
      style.largeScale *
      (height / 1080) +
    2
  );
}

function distanceOutlineFirstStep(
  width: number,
  style: OutlineDistanceStyle,
  height: number,
): number {
  const reach = Math.ceil(distanceOutlineReach(width, style, height));
  let step = 1;
  while (step * 2 < reach) step *= 2;
  return step;
}

function packStandardOutlineParams(outline: OutlineSnapshot): Uint8Array {
  const f32 = new Float32Array(8);
  f32[0] = outline.visibleColor[0] ?? 1;
  f32[1] = outline.visibleColor[1] ?? 0.5;
  f32[2] = outline.visibleColor[2] ?? 0;
  f32[3] = outline.width;
  f32[4] = outline.hiddenColor[0] ?? 0.15;
  f32[5] = outline.hiddenColor[1] ?? 0.05;
  f32[6] = outline.hiddenColor[2] ?? 0.02;
  f32[7] = outline.occlusion;
  return new Uint8Array(f32.buffer);
}

type Rect = [number, number, number, number];

function clipCoordinate(
  vp: ArrayLike<number>,
  row: 0 | 1 | 3,
  x: number,
  y: number,
  z: number,
): number {
  return (
    (vp[row] ?? 0) * x +
    (vp[row + 4] ?? 0) * y +
    (vp[row + 8] ?? 0) * z +
    (vp[row + 12] ?? (row === 3 ? 1 : 0))
  );
}

function projectWorldBox(
  vp: ArrayLike<number>,
  view: ArrayLike<number>,
  box: readonly number[],
  offset: number,
  width: number,
  height: number,
): Rect | undefined {
  const x0 = box[offset] ?? 0;
  const y0 = box[offset + 1] ?? 0;
  const z0 = box[offset + 2] ?? 0;
  const x1 = box[offset + 3] ?? 0;
  const y1 = box[offset + 4] ?? 0;
  const z1 = box[offset + 5] ?? 0;
  let loX = Infinity;
  let loY = Infinity;
  let hiX = -Infinity;
  let hiY = -Infinity;
  let behind = false;
  for (let corner = 0; corner < 8; corner += 1) {
    const x = corner & 1 ? x1 : x0;
    const y = corner & 2 ? y1 : y0;
    const z = corner & 4 ? z1 : z0;
    const w = clipCoordinate(vp, 3, x, y, z);
    if (w <= 0.001) {
      behind = true;
      continue;
    }
    const sx = ((clipCoordinate(vp, 0, x, y, z) / w) * 0.5 + 0.5) * width;
    const sy = (0.5 - (clipCoordinate(vp, 1, x, y, z) / w) * 0.5) * height;
    loX = Math.min(loX, sx);
    loY = Math.min(loY, sy);
    hiX = Math.max(hiX, sx);
    hiY = Math.max(hiY, sy);
  }
  if (behind) {
    const center = vec3.create((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    const eye = mat4.transformPoint(vec3.create(), view as never, center);
    const diagonal = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    if ((eye[2] ?? 0) >= diagonal) return undefined;
    return [0, 0, width, height];
  }
  if (!Number.isFinite(loX)) return undefined;
  return [loX, loY, hiX, hiY];
}

function outlineRegion(
  vp: ArrayLike<number>,
  view: ArrayLike<number>,
  boxes: readonly number[],
  width: number,
  height: number,
  reach: number,
): Rect {
  let region: Rect = [Infinity, Infinity, -Infinity, -Infinity];
  for (let offset = 0; offset < boxes.length; offset += 6) {
    const rect = projectWorldBox(vp, view, boxes, offset, width, height);
    if (rect === undefined) continue;
    region = [
      Math.min(region[0], rect[0] - reach - 2),
      Math.min(region[1], rect[1] - reach - 2),
      Math.max(region[2], rect[2] + reach + 2),
      Math.max(region[3], rect[3] + reach + 2),
    ];
  }
  if (boxes.length === 0) region = [0, 0, width, height];
  if (
    region[0] >= width ||
    region[1] >= height ||
    region[2] <= 0 ||
    region[3] <= 0 ||
    !Number.isFinite(region[0])
  ) {
    region = [0, 0, 0, 0];
  }
  return region;
}

function packDistanceOutlineParams(
  outline: OutlineSnapshot,
  camera: ExtractedKernelWorldView['camera'],
  width: number,
  height: number,
): Uint8Array {
  const data = new Float32Array(168);
  const style = outline.distanceStyle;
  if (style === undefined) return new Uint8Array(data.buffer);
  const px = height / 1080;
  const reach = distanceOutlineReach(outline.width, style, height);
  const proj = camera.proj ?? new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const view = camera.view ?? new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const inverse = kernelMat4Invert(proj, new Float32Array(16));
  const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

  data.set([...outline.visibleColor.slice(0, 3), style.coreIntensity], 0);
  data.set([...style.accentColor.slice(0, 3), style.accentIntensity], 4);
  data.set([outline.width * px, style.glowRadius * px, style.glowStrength, reach], 8);
  data.set(
    [
      style.accentWidth * px,
      style.accentGlowRadius * px,
      style.accentGlowStrength,
      style.accentBreathe,
    ],
    12,
  );
  data.set([outline.time ?? 0, inverse[10] ?? 0, inverse[14] ?? 0, inverse[11] ?? 0], 16);
  data.set([inverse[15] ?? 1, style.occlusionBias, style.focusScale, style.focusBrightness], 20);
  data.set([style.coreOpacity, style.accentOpacity, style.focusOpacity, style.largeScale], 24);
  data.set([0, style.distanceNear, style.distanceFar, style.distanceMinScale], 28);

  const region = outlineRegion(vp, view, outline.objectBounds ?? [], width, height, reach);
  data.set(
    [
      Math.max(0, Math.floor(region[0])),
      Math.max(0, Math.floor(region[1])),
      Math.min(width, Math.ceil(region[2])),
      Math.min(height, Math.ceil(region[3])),
    ],
    32,
  );
  let fades = 0;
  for (let i = 0; i < (outline.fadeValues?.length ?? 0); i += 1) {
    const value = outline.fadeValues?.[i] ?? 1;
    const rect = projectWorldBox(vp, view, outline.fadeBounds ?? [], i * 6, width, height);
    if (rect === undefined) continue;
    data.set([rect[0] - 1, rect[1] - 1, rect[2] + 1, rect[3] + 1], 40 + fades * 8);
    data[44 + fades * 8] = value;
    fades += 1;
  }
  data[28] = fades;
  return new Uint8Array(data.buffer);
}

function packPosUvVertices(mesh: MeshAsset): Float32Array | undefined {
  const posWin = meshAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count <= 0) return undefined;
  const uvWin = meshAttributeWindow(mesh, 'uv');
  const count = posWin.count;
  const out = new Float32Array(count * 5);
  for (let i = 0; i < count; i += 1) {
    const pBase = posWin.offset + i * posWin.stride;
    out[i * 5] = posWin.data[pBase] ?? 0;
    out[i * 5 + 1] = posWin.data[pBase + 1] ?? 0;
    out[i * 5 + 2] = posWin.data[pBase + 2] ?? 0;
    if (uvWin !== undefined && i < uvWin.count) {
      const uBase = uvWin.offset + i * uvWin.stride;
      out[i * 5 + 3] = uvWin.data[uBase] ?? 0;
      out[i * 5 + 4] = uvWin.data[uBase + 1] ?? 0;
    }
  }
  return out;
}

function expandInstanceMatrices(
  worldMat: Float32Array,
  instances: { readonly transforms: Float32Array } | undefined,
): readonly Float32Array[] {
  if (instances === undefined) return [worldMat];
  const len = instances.transforms.length;
  if (len < 16 || len % 16 !== 0) return [];
  const count = len / 16;
  const out: Float32Array[] = [];
  for (let i = 0; i < count; i += 1) {
    const sub = instances.transforms.subarray(i * 16, (i + 1) * 16);
    out.push(mat4.multiply(mat4.create(), worldMat as never, sub as never));
  }
  return out;
}

export class EcsOutlineSync {
  private handle: OutlineKernelFeatureHandle | undefined;
  private readonly meshCache = new Map<number, CachedOutlineMesh>();
  private readonly texCache = new Map<number, TextureId>();
  private lastAssets: KernelAssetApi | undefined;

  private ensureHandle(host: OutlineHostAdapter): Result<OutlineKernelFeatureHandle, KernelError> {
    if (this.handle !== undefined) return ok(this.handle);
    if (host.createOutlineFeature === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'ecs-outline-sync',
        'outlinePlugin installed on renderer',
        'install outlinePlugin from @forgeax/engine/render-kernel/plugins/outline',
      );
    }
    const created = host.createOutlineFeature(host.assets, {
      ...(host.supportsMsaaDepth === undefined
        ? {}
        : { supportsMsaaDepth: host.supportsMsaaDepth }),
      ...(host.hdrFormat === undefined ? {} : { hdrFormat: host.hdrFormat }),
      ...(host.linearLdrFormat === undefined ? {} : { linearLdrFormat: host.linearLdrFormat }),
      ...(host.rgba16floatRenderable === undefined
        ? {}
        : { rgba16floatRenderable: host.rgba16floatRenderable }),
    });
    if (!created.ok) return created;
    const reg = host.registerFeature(created.value.feature);
    if (!reg.ok) {
      created.value.dispose();
      return reg;
    }
    this.handle = created.value;
    this.lastAssets = host.assets;
    return ok(this.handle);
  }

  private resolveMesh(
    world: World,
    assets: KernelAssetApi,
    handle: number,
  ): CachedOutlineMesh | undefined {
    const cached = this.meshCache.get(handle);
    if (cached !== undefined) return cached;
    const worldAssets = world.assets as
      | { readonly read?: (h: number) => { readonly ok: boolean; readonly value?: MeshAsset } }
      | undefined;
    const readRes = worldAssets?.read?.(handle);
    if (!readRes?.ok || readRes.value === undefined || readRes.value.kind !== 'mesh') {
      return undefined;
    }
    const mesh = readRes.value;
    const verts = packPosUvVertices(mesh);
    if (verts === undefined || verts.length === 0) return undefined;
    const vBytes = asUint8(verts);
    const vRes = assets.createBuffer(
      {
        size: Math.max(4, (vBytes.byteLength + 3) & ~3),
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
        label: `outline.vb.${handle}`,
      },
      vBytes,
    );
    if (!vRes.ok) return undefined;

    let indexBuf: BufferId | undefined;
    let indexCount = 0;
    let isUint32 = false;
    if (mesh.indices !== undefined && mesh.indices.length > 0) {
      isUint32 = mesh.indices instanceof Uint32Array;
      const iBytes = asUint8(mesh.indices);
      const iRes = assets.createBuffer(
        {
          size: Math.max(4, (iBytes.byteLength + 3) & ~3),
          usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
          label: `outline.ib.${handle}`,
        },
        iBytes,
      );
      if (iRes.ok) {
        indexBuf = iRes.value;
        indexCount = mesh.indices.length;
      }
    }

    const rec: CachedOutlineMesh = {
      vertexBuf: vRes.value,
      vertexCount: verts.length / 5,
      indexBuf,
      indexCount,
      isUint32,
    };
    this.meshCache.set(handle, rec);
    return rec;
  }

  private resolveTexture(
    world: World,
    assets: KernelAssetApi,
    handle: number,
  ): TextureId | undefined {
    const cached = this.texCache.get(handle);
    if (cached !== undefined) return cached;
    const worldAssets = world.assets as
      | {
          readonly read?: (h: number) => {
            readonly ok: boolean;
            readonly value?: {
              readonly kind?: string;
              readonly format?: GPUTextureFormat;
              readonly shape?: {
                readonly extent?: { readonly width?: number; readonly height?: number };
              };
              readonly data?: ArrayBufferView;
            };
          };
        }
      | undefined;
    const readRes = worldAssets?.read?.(handle);
    if (!readRes?.ok || readRes.value?.kind !== 'texture') return undefined;
    const tex = readRes.value;
    const width = Math.max(1, tex.shape?.extent?.width ?? 1);
    const height = Math.max(1, tex.shape?.extent?.height ?? 1);
    const format = tex.format ?? 'rgba8unorm';
    const bytes = tex.data !== undefined ? asUint8(tex.data) : undefined;
    const created = assets.createTexture(
      {
        width,
        height,
        format: gpuTextureFormatToCode(format),
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: `outline.tex.${handle}`,
      },
      bytes,
    );
    if (!created.ok) return undefined;
    this.texCache.set(handle, created.value);
    return created.value;
  }

  private readMaterialCutout(
    world: World,
    assets: KernelAssetApi,
    materialHandle: number | undefined,
  ): {
    readonly alpha: number;
    readonly alphaCutoff: number;
    readonly baseColorTex: TextureId | undefined;
  } {
    if (materialHandle === undefined || materialHandle <= 0) {
      return { alpha: 1, alphaCutoff: 0, baseColorTex: undefined };
    }
    const worldAssets = world.assets as
      | { readonly read?: (h: number) => { readonly ok: boolean; readonly value?: MaterialAsset } }
      | undefined;
    const readRes = worldAssets?.read?.(materialHandle);
    if (!readRes?.ok || readRes.value?.kind !== 'material') {
      return { alpha: 1, alphaCutoff: 0, baseColorTex: undefined };
    }
    const vals = readRes.value.values as Readonly<Record<string, unknown>> | undefined;
    const baseColor = vals?.baseColor;
    const alpha =
      Array.isArray(baseColor) || ArrayBuffer.isView(baseColor)
        ? Number((baseColor as ArrayLike<number>)[3] ?? 1)
        : 1;
    const rawCutoff = vals?.alphaCutoff;
    const alphaCutoff = typeof rawCutoff === 'number' && Number.isFinite(rawCutoff) ? rawCutoff : 0;
    const texRaw = vals?.baseColorTexture ?? vals?.albedoMap ?? vals?.map;
    const texHandle =
      typeof texRaw === 'number'
        ? texRaw
        : typeof texRaw === 'object' &&
            texRaw !== null &&
            'texture' in texRaw &&
            typeof (texRaw as { readonly texture?: unknown }).texture === 'number'
          ? (texRaw as { readonly texture: number }).texture
          : undefined;
    const baseColorTex =
      texHandle !== undefined && texHandle > 0
        ? this.resolveTexture(world, assets, texHandle)
        : undefined;
    return { alpha, alphaCutoff, baseColorTex };
  }

  private buildDrawsForEntities(
    world: World,
    assets: KernelAssetApi,
    entityList: readonly number[] | undefined,
  ): readonly OutlineKernelDrawItem[] {
    if (entityList === undefined || entityList.length === 0) return [];
    const wanted = new Set<number>(entityList);
    const q = world.query({
      read: [MeshFilter, MeshRenderer, Transform],
      optional: [GlobalTransform, Visibility, Instances],
    });
    if (!q.ok) return [];
    const draws: OutlineKernelDrawItem[] = [];
    q.value.forEach((row) => {
      if (!wanted.has(Number(row.entity))) return;
      const vis = row.get(Visibility);
      if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
      const renderer = row.get(MeshRenderer);
      const filter = row.get(MeshFilter);
      const mesh = this.resolveMesh(world, assets, filter.assetHandle);
      if (mesh === undefined) return;
      const cutout = this.readMaterialCutout(world, assets, renderer.materials[0]);
      const worldMat = new Float32Array(16);
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), worldMat, 0);
      const mats = expandInstanceMatrices(worldMat, row.get(Instances));
      for (const model of mats) {
        draws.push({
          vertexBuf: mesh.vertexBuf,
          vertexCount: mesh.vertexCount,
          indexBuf: mesh.indexBuf,
          indexCount: mesh.indexCount,
          isUint32: mesh.isUint32,
          model,
          alpha: cutout.alpha,
          alphaCutoff: cutout.alphaCutoff,
          baseColorTex: cutout.baseColorTex,
        });
      }
    });
    return draws;
  }

  private extractActiveOutline(
    world: World,
    cameraEntity: EntityHandle | undefined,
  ): OutlineSnapshot | undefined {
    const q = world.query({ read: [Camera, Outline] });
    if (!q.ok) return undefined;
    let found: OutlineSnapshot | undefined;
    let fallback: OutlineSnapshot | undefined;
    q.value.forEach((row) => {
      if (found !== undefined) return;
      const resolved = resolveOutline(row.get(Outline));
      if (!resolved.ok || resolved.value === undefined) return;
      if (cameraEntity !== undefined && row.entity === cameraEntity) {
        found = resolved.value;
      } else if (fallback === undefined) {
        fallback = resolved.value;
      }
    });
    return found ?? fallback;
  }

  sync(
    world: World,
    host: OutlineHostAdapter,
    view: ExtractedKernelWorldView,
    cameraEntity: EntityHandle | undefined,
    suppress: boolean,
  ): Result<void, KernelError> {
    const snapshot = suppress ? undefined : this.extractActiveOutline(world, cameraEntity);
    if (snapshot === undefined) {
      if (this.handle !== undefined) {
        const changed = this.handle.update(undefined);
        host.setFeatureEnabled(FEATURE_OUTLINE, false);
        if (changed) host.invalidateFeatureGraph();
      }
      return ok(undefined);
    }
    const handleRes = this.ensureHandle(host);
    if (!handleRes.ok) return handleRes;
    const handle = handleRes.value;
    const draws = this.buildDrawsForEntities(world, host.assets, snapshot.entities);
    if (draws.length === 0) {
      const changed = handle.update(undefined);
      host.setFeatureEnabled(FEATURE_OUTLINE, false);
      if (changed) host.invalidateFeatureGraph();
      return ok(undefined);
    }
    const isDistance = snapshot.distanceField === true && snapshot.distanceStyle !== undefined;
    const firstStep =
      isDistance && snapshot.distanceStyle !== undefined
        ? distanceOutlineFirstStep(snapshot.width, snapshot.distanceStyle, view.height)
        : 0;
    const paramsBytes = isDistance
      ? packDistanceOutlineParams(snapshot, view.camera, view.width, view.height)
      : packStandardOutlineParams(snapshot);
    const topoChanged = handle.update({
      distanceField: isDistance,
      firstStep,
      paramsBytes,
      draws,
      ...(isDistance
        ? {
            focusDraws: this.buildDrawsForEntities(world, host.assets, snapshot.focusedEntities),
            accentDraws: this.buildDrawsForEntities(world, host.assets, snapshot.accentEntities),
            largeDraws: this.buildDrawsForEntities(world, host.assets, snapshot.largeEntities),
          }
        : {}),
    });
    host.setFeatureEnabled(FEATURE_OUTLINE, true);
    if (topoChanged) host.invalidateFeatureGraph();
    return ok(undefined);
  }

  dispose(): void {
    this.handle?.dispose();
    this.handle = undefined;
    if (this.lastAssets !== undefined) {
      for (const m of this.meshCache.values()) {
        this.lastAssets.destroyBuffer(m.vertexBuf);
        if (m.indexBuf !== undefined) this.lastAssets.destroyBuffer(m.indexBuf);
      }
      for (const t of this.texCache.values()) {
        this.lastAssets.destroyTexture(t);
      }
    }
    this.meshCache.clear();
    this.texCache.clear();
    this.lastAssets = undefined;
  }
}
