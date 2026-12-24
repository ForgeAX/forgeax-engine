import type { AssetHandle, MaterialAsset, MeshAsset, TextureAsset } from '@forgeax/engine-types';
import {
  type BufferId,
  type KernelAssetApi,
  type PointsLinesBlendMode,
  type PointsLinesKernelDrawItem,
  type PointsLinesKernelFeatureHandle,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  type TextureId,
} from '../core-index.js';
import { writeKernelPoseMatrixAt } from './scene-helpers.js';

const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_INDEX = 0x10;
const GPU_BUF_COPY_DST = 0x08;
const GPU_TEX_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;
const POINT_CORNERS = [-1, -1, -1, 1, 1, -1, 1, 1] as const;

export interface PointsLinesSyncHooks {
  readonly copyMeshAttribute: (
    mesh: MeshAsset,
    name: 'position' | 'color' | 'uv1',
  ) => ArrayBuffer | Float32Array | Uint16Array | undefined;
  readonly comps: {
    readonly MeshFilter: unknown;
    readonly MeshRenderer: unknown;
    readonly Lines: unknown;
    readonly Points: unknown;
    readonly GlobalTransform: unknown;
    readonly Transform: unknown;
  };
  readonly isEntityHidden?: (world: unknown, entity: unknown) => boolean;
}

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

interface CachedExpandedBuffers {
  readonly revision: number;
  readonly vertexBuf: BufferId;
  readonly indexBuf: BufferId;
  readonly indexCount: number;
}

interface CachedTexEntry {
  readonly revision: number;
  readonly textureId: TextureId;
}

interface PointsLinesStyle {
  readonly sizeOrWidth: number;
  readonly worldUnits: boolean;
  readonly pointShape: number;
  readonly pointMinPixelSize: number;
  readonly dashSize: number;
  readonly gapSize: number;
  readonly dashOffset: number;
  readonly roundCap: boolean;
}

function getWorldAssetRegistry(world: unknown): AssetRegistryLike | undefined {
  const reg = (world as { readonly assets?: Partial<AssetRegistryLike> | null } | null)?.assets;
  return reg && typeof reg.snapshot === 'function' ? (reg as AssetRegistryLike) : undefined;
}

function readAsset<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
  const snapRes = registry.snapshot(handle);
  if (!snapRes.ok) return undefined;
  const snap = snapRes.value;
  try {
    const readRes = snap.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snap.dispose();
  }
}

function readPositions(
  mesh: MeshAsset,
  copyAttr: PointsLinesSyncHooks['copyMeshAttribute'],
): Float32Array {
  const attribute =
    mesh.attributeStorage === 'interleaved'
      ? copyAttr(mesh, 'position')
      : mesh.attributes?.position;
  if (attribute instanceof Float32Array && attribute.length >= 3) return attribute;
  const vertexCount = Math.floor(mesh.vertices.length / 3);
  const stride = vertexCount > 0 ? Math.floor(mesh.vertices.length / vertexCount) : 3;
  const positions = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    const src = v * stride;
    positions.set(mesh.vertices.subarray(src, src + 3), v * 3);
  }
  return positions;
}

function floatStream(
  value: ArrayBuffer | Float32Array | Uint16Array | undefined,
): Float32Array | undefined {
  if (value instanceof Float32Array) return value;
  return value instanceof ArrayBuffer ? new Float32Array(value) : undefined;
}

function emitLineQuad(
  vertices: number[],
  indices: number[],
  start: readonly [number, number, number],
  end: readonly [number, number, number],
  previous: readonly [number, number, number],
  next: readonly [number, number, number],
  startDistance: number,
  endDistance: number,
): void {
  const base = vertices.length / 12;
  const corners: readonly (readonly [number, number])[] = [
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ];
  for (const [cx, cy] of corners) {
    const nb = cx < 0 ? previous : next;
    vertices.push(
      start[0],
      start[1],
      start[2],
      end[0],
      end[1],
      end[2],
      cx,
      cy,
      nb[0],
      nb[1],
      nb[2],
      cx < 0 ? startDistance : endDistance,
    );
  }
  indices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
}

function samePoint3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function readSubmeshElements(
  mesh: MeshAsset,
  submesh: MeshAsset['submeshes'][number],
  sourceCursor: number,
): number[] {
  if (mesh.indices !== undefined && submesh.indexCount > 0) {
    return Array.from(
      mesh.indices.slice(submesh.indexOffset, submesh.indexOffset + submesh.indexCount),
    );
  }
  return Array.from({ length: submesh.vertexCount }, (_, i) => sourceCursor + i);
}

function expandLineSubmesh(
  sourcePositions: Float32Array,
  elements: number[],
  strip: boolean,
  vertices: number[],
  indices: number[],
): void {
  const point = (el: number): readonly [number, number, number] => {
    const off = (elements[el] ?? 0) * 3;
    return [
      sourcePositions[off] ?? 0,
      sourcePositions[off + 1] ?? 0,
      sourcePositions[off + 2] ?? 0,
    ];
  };
  if (strip) {
    let count = 0;
    for (let i = 0; i < elements.length; i++) {
      if (count === 0 || !samePoint3(point(i), point(count - 1))) {
        elements[count++] = elements[i] ?? 0;
      }
    }
    elements.length = count;
  }
  const closed = strip && elements.length > 2 && samePoint3(point(0), point(elements.length - 1));
  let distance = 0;
  const step = strip ? 1 : 2;
  for (let el = 0; el + 1 < elements.length; el += step) {
    const start = point(el);
    const end = point(el + 1);
    const length = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
    const prevIdx = el > 0 ? el - 1 : closed ? elements.length - 2 : 0;
    const nextIdx = el + 2 < elements.length ? el + 2 : closed ? 1 : el + 1;
    const prev = strip ? point(prevIdx) : start;
    const next = strip ? point(nextIdx) : end;
    emitLineQuad(vertices, indices, start, end, prev, next, distance, distance + length);
    distance += length;
  }
}

function expandLinesGeometry(
  mesh: MeshAsset,
  copyAttr: PointsLinesSyncHooks['copyMeshAttribute'],
): { readonly vertices: Float32Array; readonly indices: Uint32Array } {
  const sourcePositions = readPositions(mesh, copyAttr);
  const vertices: number[] = [];
  const indices: number[] = [];
  let sourceCursor = 0;
  for (const submesh of mesh.submeshes) {
    if (submesh.topology === 'line-list' || submesh.topology === 'line-strip') {
      const elements = readSubmeshElements(mesh, submesh, sourceCursor);
      expandLineSubmesh(
        sourcePositions,
        elements,
        submesh.topology === 'line-strip',
        vertices,
        indices,
      );
    }
    sourceCursor += submesh.vertexCount;
  }
  return { vertices: new Float32Array(vertices), indices: new Uint32Array(indices) };
}

function collectPointElements(mesh: MeshAsset): number[] {
  const elements: number[] = [];
  let sourceCursor = 0;
  for (const submesh of mesh.submeshes) {
    if (submesh.topology === 'point-list') {
      for (const el of readSubmeshElements(mesh, submesh, sourceCursor)) elements.push(el);
    }
    sourceCursor += submesh.vertexCount;
  }
  return elements;
}

function writePointQuad(
  vertices: Float32Array,
  indices: Uint32Array,
  p: number,
  pos: readonly [number, number, number],
  scale: number,
  rgba: readonly [number, number, number, number],
): void {
  for (let corner = 0; corner < 4; corner++) {
    const off = (p * 4 + corner) * 12;
    vertices[off] = pos[0];
    vertices[off + 1] = pos[1];
    vertices[off + 2] = pos[2];
    vertices[off + 3] = scale;
    vertices[off + 6] = POINT_CORNERS[corner * 2] ?? 0;
    vertices[off + 7] = POINT_CORNERS[corner * 2 + 1] ?? 0;
    vertices[off + 8] = rgba[0];
    vertices[off + 9] = rgba[1];
    vertices[off + 10] = rgba[2];
    vertices[off + 11] = rgba[3];
  }
  const base = p * 4;
  const iOff = p * 6;
  indices[iOff] = base;
  indices[iOff + 1] = base + 1;
  indices[iOff + 2] = base + 2;
  indices[iOff + 3] = base + 2;
  indices[iOff + 4] = base + 1;
  indices[iOff + 5] = base + 3;
}

function expandPointsGeometry(
  mesh: MeshAsset,
  copyAttr: PointsLinesSyncHooks['copyMeshAttribute'],
): { readonly vertices: Float32Array; readonly indices: Uint32Array } {
  const sourcePositions = readPositions(mesh, copyAttr);
  const elements = collectPointElements(mesh);
  const colors = floatStream(
    mesh.attributeStorage === 'interleaved' ? copyAttr(mesh, 'color') : mesh.attributes?.color,
  );
  const sizes = floatStream(
    mesh.attributeStorage === 'interleaved' ? copyAttr(mesh, 'uv1') : mesh.attributes?.uv1,
  );
  const count = elements.length;
  const vertices = new Float32Array(count * 48);
  const indices = new Uint32Array(count * 6);
  for (let p = 0; p < count; p++) {
    const src = elements[p] ?? 0;
    const pos: readonly [number, number, number] = [
      sourcePositions[src * 3] ?? 0,
      sourcePositions[src * 3 + 1] ?? 0,
      sourcePositions[src * 3 + 2] ?? 0,
    ];
    const scale = sizes?.[src * 2] ?? 1;
    const cOff = src * 4;
    const hasTint = colors !== undefined && cOff + 4 <= colors.length;
    const rgba: readonly [number, number, number, number] = hasTint
      ? [colors[cOff] ?? 1, colors[cOff + 1] ?? 1, colors[cOff + 2] ?? 1, colors[cOff + 3] ?? 1]
      : [1, 1, 1, 1];
    writePointQuad(vertices, indices, p, pos, scale, rgba);
  }
  return { vertices, indices };
}

function extractMaterialTexHandle(
  vals: Readonly<Record<string, unknown>> | undefined,
): AssetHandle | undefined {
  const texVal = vals?.baseColorTexture ?? vals?.albedoTexture;
  if (typeof texVal === 'number' && texVal > 0) return texVal as unknown as AssetHandle;
  if (typeof texVal === 'object' && texVal !== null) {
    const inner = (texVal as { readonly texture?: unknown }).texture;
    if (typeof inner === 'number' && inner > 0) return inner as unknown as AssetHandle;
  }
  return undefined;
}

function extractMaterialRenderMode(
  mat: MaterialAsset,
  alpha: number,
): { readonly blendMode: PointsLinesBlendMode; readonly depthWrite: boolean } {
  let blendMode: PointsLinesBlendMode = 'opaque';
  let depthWrite = true;
  const rs = mat.passes?.[0]?.renderState;
  if (rs !== undefined) {
    if (rs.depthWriteEnabled === false) depthWrite = false;
    const blend = rs.blend;
    if (blend !== undefined && blend !== null && typeof blend === 'object') {
      const dst = (blend as GPUBlendState).color?.dstFactor;
      blendMode = dst === 'one' ? 'additive' : 'alpha';
    }
  }
  if (blendMode === 'opaque' && alpha < 0.999) {
    return { blendMode: 'alpha', depthWrite: false };
  }
  return { blendMode, depthWrite };
}

function resolveMaterialProps(
  registry: AssetRegistryLike,
  matHandle: AssetHandle | undefined,
): {
  readonly baseColor: readonly [number, number, number, number];
  readonly alphaCutoff: number;
  readonly blendMode: PointsLinesBlendMode;
  readonly depthWrite: boolean;
  readonly texHandle: AssetHandle | undefined;
} {
  if (matHandle === undefined || Number(matHandle) <= 0) {
    return {
      baseColor: [1, 1, 1, 1],
      alphaCutoff: 0,
      blendMode: 'opaque',
      depthWrite: true,
      texHandle: undefined,
    };
  }
  const mat = readAsset<MaterialAsset>(registry, matHandle);
  if (mat === undefined) {
    return {
      baseColor: [1, 1, 1, 1],
      alphaCutoff: 0,
      blendMode: 'opaque',
      depthWrite: true,
      texHandle: undefined,
    };
  }
  const vals = mat.values as Readonly<Record<string, unknown>> | undefined;
  const bc = vals?.baseColor;
  const baseColor: [number, number, number, number] =
    Array.isArray(bc) && bc.length >= 3
      ? [Number(bc[0] ?? 1), Number(bc[1] ?? 1), Number(bc[2] ?? 1), Number(bc[3] ?? 1)]
      : [1, 1, 1, 1];
  const alphaCutoff =
    typeof vals?.alphaCutoff === 'number' && Number.isFinite(vals.alphaCutoff)
      ? vals.alphaCutoff
      : 0;
  const texHandle = extractMaterialTexHandle(vals);
  const { blendMode, depthWrite } = extractMaterialRenderMode(mat, baseColor[3]);
  return { baseColor, alphaCutoff, blendMode, depthWrite, texHandle };
}

interface WorldQueryRowLike {
  readonly entity: unknown;
  get(comp: unknown): Record<string, unknown> | undefined;
}

interface WorldQueryLike {
  query(spec: { readonly read: readonly unknown[]; readonly optional?: readonly unknown[] }): {
    readonly ok: boolean;
    readonly value: { forEach(cb: (row: WorldQueryRowLike) => void): void };
  };
}

export class KernelPointsLinesSync {
  private readonly meshCache = new Map<string, CachedExpandedBuffers>();
  private readonly texCache = new Map<number, CachedTexEntry>();

  constructor(
    private readonly assets: KernelAssetApi,
    private readonly hooks: PointsLinesSyncHooks,
  ) {}

  private ensureExpandedBuffers(
    registry: AssetRegistryLike,
    kind: 'lines' | 'points',
    meshHandle: AssetHandle,
    seenKeys: Set<string>,
  ): CachedExpandedBuffers | undefined {
    const revRes = registry.revision(meshHandle);
    const rev = revRes.ok ? revRes.value : 0;
    const cacheKey = `${kind}:${Number(meshHandle)}`;
    seenKeys.add(cacheKey);
    const cached = this.meshCache.get(cacheKey);
    if (cached !== undefined && cached.revision === rev) return cached;
    const mesh = readAsset<MeshAsset>(registry, meshHandle);
    if (mesh === undefined) return undefined;
    const expanded =
      kind === 'lines'
        ? expandLinesGeometry(mesh, this.hooks.copyMeshAttribute)
        : expandPointsGeometry(mesh, this.hooks.copyMeshAttribute);
    if (expanded.indices.length === 0) return undefined;
    const vbRes = this.assets.createBuffer({
      size: Math.max(16, expanded.vertices.byteLength),
      usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      label: `points-lines.vb.${cacheKey}`,
    });
    if (!vbRes.ok) return undefined;
    const ibRes = this.assets.createBuffer({
      size: Math.max(16, expanded.indices.byteLength),
      usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
      label: `points-lines.ib.${cacheKey}`,
    });
    if (!ibRes.ok) {
      this.assets.destroyBuffer(vbRes.value);
      return undefined;
    }
    this.assets.writeBuffer(
      vbRes.value,
      0,
      new Uint8Array(
        expanded.vertices.buffer,
        expanded.vertices.byteOffset,
        expanded.vertices.byteLength,
      ),
    );
    this.assets.writeBuffer(
      ibRes.value,
      0,
      new Uint8Array(
        expanded.indices.buffer,
        expanded.indices.byteOffset,
        expanded.indices.byteLength,
      ),
    );
    if (cached !== undefined) {
      this.assets.destroyBuffer(cached.vertexBuf);
      this.assets.destroyBuffer(cached.indexBuf);
    }
    const next: CachedExpandedBuffers = {
      revision: rev,
      vertexBuf: vbRes.value,
      indexBuf: ibRes.value,
      indexCount: expanded.indices.length,
    };
    this.meshCache.set(cacheKey, next);
    return next;
  }

  private pushDraw(
    registry: AssetRegistryLike,
    draws: PointsLinesKernelDrawItem[],
    seenKeys: Set<string>,
    kind: 'lines' | 'points',
    meshHandle: AssetHandle,
    matHandle: AssetHandle | undefined,
    model: Float32Array,
    style: PointsLinesStyle,
  ): void {
    if (Number(meshHandle) <= 0) return;
    const cached = this.ensureExpandedBuffers(registry, kind, meshHandle, seenKeys);
    if (cached === undefined) return;
    const mat = resolveMaterialProps(registry, matHandle);
    const baseColorTex =
      mat.texHandle !== undefined ? this.ensureTexture(registry, mat.texHandle) : undefined;
    draws.push({
      kind,
      vertexBuf: cached.vertexBuf,
      indexBuf: cached.indexBuf,
      indexCount: cached.indexCount,
      model,
      sizeOrWidth: style.sizeOrWidth,
      worldUnits: style.worldUnits,
      pointShape: style.pointShape,
      pointMinPixelSize: style.pointMinPixelSize,
      dashSize: style.dashSize,
      gapSize: style.gapSize,
      dashOffset: style.dashOffset,
      roundCap: style.roundCap,
      baseColor: mat.baseColor,
      alphaCutoff: mat.alphaCutoff,
      blendMode: mat.blendMode,
      depthWrite: mat.depthWrite,
      baseColorTex,
      sampler: undefined,
    });
  }

  sync(world: unknown, feature: PointsLinesKernelFeatureHandle): boolean {
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return feature.setDraws([]);
    const w = world as WorldQueryLike;
    const { MeshFilter, MeshRenderer, Lines, Points, GlobalTransform, Transform } =
      this.hooks.comps;
    const draws: PointsLinesKernelDrawItem[] = [];
    const seenKeys = new Set<string>();
    const readModel = (row: WorldQueryRowLike): Float32Array => {
      const out = new Float32Array(16);
      writeKernelPoseMatrixAt(
        row.get(GlobalTransform) as never,
        row.get(Transform) as never,
        out,
        0,
      );
      return out;
    };

    const linesQ = w.query({
      read: [MeshFilter, MeshRenderer, Lines],
      optional: [GlobalTransform, Transform],
    });
    if (linesQ.ok) {
      linesQ.value.forEach((row) => {
        if (this.hooks.isEntityHidden?.(world, row.entity)) return;
        const mf = row.get(MeshFilter) as { readonly assetHandle: AssetHandle };
        const mr = row.get(MeshRenderer) as { readonly materials?: readonly AssetHandle[] };
        const ln = row.get(Lines) as {
          readonly width: number;
          readonly widthUnits: number;
          readonly dashSize: number;
          readonly gapSize: number;
          readonly dashOffset: number;
          readonly cap: number;
        };
        const width = Number.isFinite(ln.width) && ln.width > 0 ? ln.width : 1;
        this.pushDraw(
          registry,
          draws,
          seenKeys,
          'lines',
          mf.assetHandle,
          mr.materials?.[0],
          readModel(row),
          {
            sizeOrWidth: width,
            worldUnits: ln.widthUnits === 1,
            pointShape: 0,
            pointMinPixelSize: 0,
            dashSize: Number.isFinite(ln.dashSize) && ln.dashSize > 0 ? ln.dashSize : 1,
            gapSize: Number.isFinite(ln.gapSize) && ln.gapSize > 0 ? ln.gapSize : 0,
            dashOffset: Number.isFinite(ln.dashOffset) ? ln.dashOffset : 0,
            roundCap: ln.cap === 1,
          },
        );
      });
    }

    const pointsQ = w.query({
      read: [MeshFilter, MeshRenderer, Points],
      optional: [GlobalTransform, Transform],
    });
    if (pointsQ.ok) {
      pointsQ.value.forEach((row) => {
        if (this.hooks.isEntityHidden?.(world, row.entity)) return;
        const mf = row.get(MeshFilter) as { readonly assetHandle: AssetHandle };
        const mr = row.get(MeshRenderer) as { readonly materials?: readonly AssetHandle[] };
        const pt = row.get(Points) as {
          readonly size: number;
          readonly sizeUnits: number;
          readonly shape?: number;
          readonly minPixelSize: number;
        };
        const size = Number.isFinite(pt.size) && pt.size > 0 ? pt.size : 4;
        this.pushDraw(
          registry,
          draws,
          seenKeys,
          'points',
          mf.assetHandle,
          mr.materials?.[0],
          readModel(row),
          {
            sizeOrWidth: size,
            worldUnits: pt.sizeUnits === 1,
            pointShape: pt.shape ?? 0,
            pointMinPixelSize:
              Number.isFinite(pt.minPixelSize) && pt.minPixelSize > 0 ? pt.minPixelSize : 0,
            dashSize: 1,
            gapSize: 0,
            dashOffset: 0,
            roundCap: false,
          },
        );
      });
    }

    for (const [key, entry] of this.meshCache) {
      if (!seenKeys.has(key)) {
        this.assets.destroyBuffer(entry.vertexBuf);
        this.assets.destroyBuffer(entry.indexBuf);
        this.meshCache.delete(key);
      }
    }
    return feature.setDraws(draws);
  }

  private ensureTexture(registry: AssetRegistryLike, handle: AssetHandle): TextureId | undefined {
    const key = Number(handle);
    const revRes = registry.revision(handle);
    const rev = revRes.ok ? revRes.value : 0;
    const cached = this.texCache.get(key);
    if (cached !== undefined && cached.revision === rev) return cached.textureId;
    const tex = readAsset<TextureAsset>(registry, handle);
    if (tex === undefined || !(tex.data instanceof Uint8Array)) return undefined;
    const width = Math.max(1, (tex.shape?.extent?.width ?? 1) | 0);
    const height = Math.max(1, (tex.shape?.extent?.height ?? 1) | 0);
    const isSrgb = tex.colorSpace === 'srgb' || tex.format === 'rgba8unorm-srgb';
    const res = this.assets.createTexture(
      {
        width,
        height,
        format: isSrgb ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_BINDING | GPU_TEX_COPY_DST,
        label: `points-lines.tex.${key}`,
      },
      tex.data,
    );
    if (!res.ok) return undefined;
    if (cached !== undefined) this.assets.destroyTexture(cached.textureId);
    this.texCache.set(key, { revision: rev, textureId: res.value });
    return res.value;
  }

  dispose(): void {
    for (const entry of this.meshCache.values()) {
      this.assets.destroyBuffer(entry.vertexBuf);
      this.assets.destroyBuffer(entry.indexBuf);
    }
    this.meshCache.clear();
    for (const entry of this.texCache.values()) this.assets.destroyTexture(entry.textureId);
    this.texCache.clear();
  }
}
