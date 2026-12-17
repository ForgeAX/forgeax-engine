// Synchronizes ECS `Lines` and `Points` entities into GPU triangle-expanded buffers for
// `PointsLinesKernelFeature` (consuming single-authority `points-lines.wgsl`).

import type { World } from '@forgeax/engine-ecs';
import { copyMeshAttribute } from '@forgeax/engine-geometry';
import {
  type BufferId,
  type KernelAssetApi,
  type PointsLinesBlendMode,
  type PointsLinesKernelDrawItem,
  type PointsLinesKernelFeatureHandle,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { LineCapValue, Lines, LineWidthUnitsValue } from '../components/lines';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { PointSizeUnitsValue, Points } from '../components/points';

const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_INDEX = 0x10;
const GPU_BUF_COPY_DST = 0x08;
const GPU_TEX_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;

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

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as unknown as { readonly assets?: unknown }).assets;
  if (
    candidate !== undefined &&
    candidate !== null &&
    typeof (candidate as AssetRegistryLike).snapshot === 'function'
  ) {
    return candidate as AssetRegistryLike;
  }
  return undefined;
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

function writeTrsMatrix(
  pos: ArrayLike<number>,
  quat: ArrayLike<number>,
  scale: ArrayLike<number>,
  out: Float32Array,
): void {
  const x = quat[0] ?? 0;
  const y = quat[1] ?? 0;
  const z = quat[2] ?? 0;
  const w = quat[3] ?? 1;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  const sx = scale[0] ?? 1;
  const sy = scale[1] ?? 1;
  const sz = scale[2] ?? 1;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = pos[0] ?? 0;
  out[13] = pos[1] ?? 0;
  out[14] = pos[2] ?? 0;
  out[15] = 1;
}

function readPositions(mesh: MeshAsset): Float32Array {
  const attribute =
    mesh.attributeStorage === 'interleaved'
      ? copyMeshAttribute(mesh, 'position')
      : mesh.attributes?.position;
  if (attribute instanceof Float32Array && attribute.length >= 3) {
    return attribute;
  }
  const vertexCount = Math.floor(mesh.vertices.length / 3);
  const stride = vertexCount > 0 ? Math.floor(mesh.vertices.length / vertexCount) : 3;
  const positions = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    const src = v * stride;
    positions.set(mesh.vertices.subarray(src, src + 3), v * 3);
  }
  return positions;
}

function floatStream(value: ArrayBuffer | Float32Array | Uint16Array | undefined) {
  if (value instanceof Float32Array) return value;
  return value instanceof ArrayBuffer ? new Float32Array(value) : undefined;
}

const POINT_CORNERS = [-1, -1, -1, 1, 1, -1, 1, 1] as const;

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

function expandLinesGeometry(mesh: MeshAsset): {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
} {
  const sourcePositions = readPositions(mesh);
  const vertices: number[] = [];
  const indices: number[] = [];
  let sourceCursor = 0;
  for (const submesh of mesh.submeshes) {
    if (submesh.topology !== 'line-list' && submesh.topology !== 'line-strip') {
      sourceCursor += submesh.vertexCount;
      continue;
    }
    const elements =
      mesh.indices !== undefined && submesh.indexCount > 0
        ? Array.from(
            mesh.indices.slice(submesh.indexOffset, submesh.indexOffset + submesh.indexCount),
          )
        : Array.from({ length: submesh.vertexCount }, (_, i) => sourceCursor + i);
    const point = (el: number): readonly [number, number, number] => {
      const off = (elements[el] ?? 0) * 3;
      return [
        sourcePositions[off] ?? 0,
        sourcePositions[off + 1] ?? 0,
        sourcePositions[off + 2] ?? 0,
      ];
    };
    const same = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
      a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    const strip = submesh.topology === 'line-strip';
    if (strip) {
      let count = 0;
      for (let i = 0; i < elements.length; i++) {
        if (count === 0 || !same(point(i), point(count - 1))) {
          elements[count++] = elements[i] ?? 0;
        }
      }
      elements.length = count;
    }
    const closed = strip && elements.length > 2 && same(point(0), point(elements.length - 1));
    let distance = 0;
    for (let el = 0; el + 1 < elements.length; el += strip ? 1 : 2) {
      const start = point(el);
      const end = point(el + 1);
      const length = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
      const prev = strip ? point(el > 0 ? el - 1 : closed ? elements.length - 2 : 0) : start;
      const next = strip ? point(el + 2 < elements.length ? el + 2 : closed ? 1 : el + 1) : end;
      emitLineQuad(vertices, indices, start, end, prev, next, distance, distance + length);
      distance += length;
    }
    sourceCursor += submesh.vertexCount;
  }
  return { vertices: new Float32Array(vertices), indices: new Uint32Array(indices) };
}

function expandPointsGeometry(mesh: MeshAsset): {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
} {
  const sourcePositions = readPositions(mesh);
  const elements: number[] = [];
  let sourceCursor = 0;
  for (const submesh of mesh.submeshes) {
    if (submesh.topology === 'point-list') {
      if (mesh.indices !== undefined && submesh.indexCount > 0) {
        const end = submesh.indexOffset + submesh.indexCount;
        for (let i = submesh.indexOffset; i < end; i++) elements.push(mesh.indices[i] ?? 0);
      } else {
        for (let i = 0; i < submesh.vertexCount; i++) elements.push(sourceCursor + i);
      }
    }
    sourceCursor += submesh.vertexCount;
  }
  const colors = floatStream(
    mesh.attributeStorage === 'interleaved'
      ? copyMeshAttribute(mesh, 'color')
      : mesh.attributes?.color,
  );
  const sizes = floatStream(
    mesh.attributeStorage === 'interleaved' ? copyMeshAttribute(mesh, 'uv1') : mesh.attributes?.uv1,
  );
  const count = elements.length;
  const vertices = new Float32Array(count * 48);
  const indices = new Uint32Array(count * 6);
  for (let p = 0; p < count; p++) {
    const src = elements[p] ?? 0;
    const x = sourcePositions[src * 3] ?? 0;
    const y = sourcePositions[src * 3 + 1] ?? 0;
    const z = sourcePositions[src * 3 + 2] ?? 0;
    const scale = sizes?.[src * 2] ?? 1;
    const cOff = src * 4;
    const hasTint = colors !== undefined && cOff + 4 <= colors.length;
    const r = hasTint ? (colors[cOff] as number) : 1;
    const g = hasTint ? (colors[cOff + 1] as number) : 1;
    const b = hasTint ? (colors[cOff + 2] as number) : 1;
    const a = hasTint ? (colors[cOff + 3] as number) : 1;
    for (let corner = 0; corner < 4; corner++) {
      const off = (p * 4 + corner) * 12;
      vertices[off] = x;
      vertices[off + 1] = y;
      vertices[off + 2] = z;
      vertices[off + 3] = scale;
      vertices[off + 6] = POINT_CORNERS[corner * 2] ?? 0;
      vertices[off + 7] = POINT_CORNERS[corner * 2 + 1] ?? 0;
      vertices[off + 8] = r;
      vertices[off + 9] = g;
      vertices[off + 10] = b;
      vertices[off + 11] = a;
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
  return { vertices, indices };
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
  let baseColor: [number, number, number, number] = [1, 1, 1, 1];
  let alphaCutoff = 0;
  let blendMode: PointsLinesBlendMode = 'opaque';
  let depthWrite = true;
  let texHandle: AssetHandle | undefined;
  if (matHandle !== undefined && Number(matHandle) > 0) {
    const mat = readAsset<MaterialAsset>(registry, matHandle);
    if (mat !== undefined) {
      const vals = mat.values as Readonly<Record<string, unknown>> | undefined;
      const bc = vals?.baseColor;
      if (Array.isArray(bc) && bc.length >= 3) {
        baseColor = [
          Number(bc[0] ?? 1),
          Number(bc[1] ?? 1),
          Number(bc[2] ?? 1),
          Number(bc[3] ?? 1),
        ];
      }
      if (typeof vals?.alphaCutoff === 'number' && Number.isFinite(vals.alphaCutoff)) {
        alphaCutoff = vals.alphaCutoff;
      }
      const texVal = vals?.baseColorTexture ?? vals?.albedoTexture;
      if (typeof texVal === 'number' && texVal > 0) {
        texHandle = texVal as unknown as AssetHandle;
      } else if (typeof texVal === 'object' && texVal !== null) {
        const inner = (texVal as { readonly texture?: unknown }).texture;
        if (typeof inner === 'number' && inner > 0) {
          texHandle = inner as unknown as AssetHandle;
        }
      }
      const pass0 = mat.passes?.[0];
      const rs = pass0?.renderState;
      if (rs !== undefined) {
        if (rs.depthWriteEnabled === false) depthWrite = false;
        const blend = rs.blend;
        if (blend !== undefined && blend !== null && typeof blend === 'object') {
          const dst = (blend as GPUBlendState).color?.dstFactor;
          blendMode = dst === 'one' ? 'additive' : 'alpha';
        }
      }
      if (blendMode === 'opaque' && baseColor[3] < 0.999) {
        blendMode = 'alpha';
        depthWrite = false;
      }
    }
  }
  return { baseColor, alphaCutoff, blendMode, depthWrite, texHandle };
}

export class EcsPointsLinesSync {
  private readonly meshCache = new Map<string, CachedExpandedBuffers>();
  private readonly texCache = new Map<number, CachedTexEntry>();

  constructor(private readonly assets: KernelAssetApi) {}

  sync(world: World, feature: PointsLinesKernelFeatureHandle): boolean {
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) {
      return feature.setDraws([]);
    }
    const draws: PointsLinesKernelDrawItem[] = [];
    const seenKeys = new Set<string>();

    const pushEntity = (
      kind: 'lines' | 'points',
      meshHandle: AssetHandle,
      matHandle: AssetHandle | undefined,
      model: Float32Array,
      style: {
        readonly sizeOrWidth: number;
        readonly worldUnits: boolean;
        readonly pointShape: number;
        readonly pointMinPixelSize: number;
        readonly dashSize: number;
        readonly gapSize: number;
        readonly dashOffset: number;
        readonly roundCap: boolean;
      },
    ) => {
      if (Number(meshHandle) <= 0) return;
      const revRes = registry.revision(meshHandle);
      const rev = revRes.ok ? revRes.value : 0;
      const cacheKey = `${kind}:${Number(meshHandle)}`;
      seenKeys.add(cacheKey);
      let cached = this.meshCache.get(cacheKey);
      if (cached === undefined || cached.revision !== rev) {
        const mesh = readAsset<MeshAsset>(registry, meshHandle);
        if (mesh === undefined) return;
        const expanded = kind === 'lines' ? expandLinesGeometry(mesh) : expandPointsGeometry(mesh);
        if (expanded.indices.length === 0) return;
        const vbRes = this.assets.createBuffer({
          size: Math.max(16, expanded.vertices.byteLength),
          usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
          label: `points-lines.vb.${cacheKey}`,
        });
        if (!vbRes.ok) return;
        const ibRes = this.assets.createBuffer({
          size: Math.max(16, expanded.indices.byteLength),
          usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
          label: `points-lines.ib.${cacheKey}`,
        });
        if (!ibRes.ok) {
          this.assets.destroyBuffer(vbRes.value);
          return;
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
        cached = {
          revision: rev,
          vertexBuf: vbRes.value,
          indexBuf: ibRes.value,
          indexCount: expanded.indices.length,
        };
        this.meshCache.set(cacheKey, cached);
      }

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
    };

    const readModel = (
      gt: { readonly world?: ArrayLike<number> } | undefined,
      tr:
        | {
            readonly pos: ArrayLike<number>;
            readonly quat: ArrayLike<number>;
            readonly scale: ArrayLike<number>;
          }
        | undefined,
    ): Float32Array => {
      const out = new Float32Array(16);
      if (gt?.world !== undefined && gt.world.length >= 16) {
        for (let i = 0; i < 16; i++) out[i] = Number(gt.world[i] ?? 0);
      } else if (tr !== undefined) {
        writeTrsMatrix(tr.pos, tr.quat, tr.scale, out);
      } else {
        out[0] = 1;
        out[5] = 1;
        out[10] = 1;
        out[15] = 1;
      }
      return out;
    };

    const linesQ = world.query({
      read: [MeshFilter, MeshRenderer, Lines],
      optional: [GlobalTransform, Transform],
    });
    if (linesQ.ok) {
      linesQ.value.forEach((row) => {
        const mf = row.get(MeshFilter);
        const mr = row.get(MeshRenderer);
        const ln = row.get(Lines);
        const width = Number.isFinite(ln.width) && ln.width > 0 ? ln.width : 1;
        pushEntity(
          'lines',
          mf.assetHandle,
          mr.materials?.[0],
          readModel(row.get(GlobalTransform), row.get(Transform)),
          {
            sizeOrWidth: width,
            worldUnits: ln.widthUnits === LineWidthUnitsValue.world,
            pointShape: 0,
            pointMinPixelSize: 0,
            dashSize: Number.isFinite(ln.dashSize) && ln.dashSize > 0 ? ln.dashSize : 1,
            gapSize: Number.isFinite(ln.gapSize) && ln.gapSize > 0 ? ln.gapSize : 0,
            dashOffset: Number.isFinite(ln.dashOffset) ? ln.dashOffset : 0,
            roundCap: ln.cap === LineCapValue.round,
          },
        );
      });
    }

    const pointsQ = world.query({
      read: [MeshFilter, MeshRenderer, Points],
      optional: [GlobalTransform, Transform],
    });
    if (pointsQ.ok) {
      pointsQ.value.forEach((row) => {
        const mf = row.get(MeshFilter);
        const mr = row.get(MeshRenderer);
        const pt = row.get(Points);
        const size = Number.isFinite(pt.size) && pt.size > 0 ? pt.size : 4;
        pushEntity(
          'points',
          mf.assetHandle,
          mr.materials?.[0],
          readModel(row.get(GlobalTransform), row.get(Transform)),
          {
            sizeOrWidth: size,
            worldUnits: pt.sizeUnits === PointSizeUnitsValue.world,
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

    // Retire meshes no longer referenced in the scene.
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
    const width = Math.max(
      1,
      (tex.shape?.extent?.width ?? (tex as { readonly width?: number }).width ?? 1) | 0,
    );
    const height = Math.max(
      1,
      (tex.shape?.extent?.height ?? (tex as { readonly height?: number }).height ?? 1) | 0,
    );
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
    for (const entry of this.texCache.values()) {
      this.assets.destroyTexture(entry.textureId);
    }
    this.texCache.clear();
  }
}
