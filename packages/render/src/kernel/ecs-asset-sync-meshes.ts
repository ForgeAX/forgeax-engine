import {
  copyMeshAttribute,
  decodeTangentFrame32,
  meshAttributeWindow,
} from '@forgeax/engine-geometry';
import {
  type KernelMeshVertexStreamDesc,
  type KernelResourceKey,
  type KernelStandardMeshInput,
  packFiveStreamSkinned36B,
  packFiveStreamStatic24B,
  packKernelMeshChannels,
  STANDARD_VERTEX_LOCATIONS,
  VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
  WGSL_KERNEL_4BGL_PBR,
} from '@forgeax/engine-render-kernel';
import type { MeshAsset } from '@forgeax/engine-types';

/** Required split-stream buffer usage (`VERTEX | COPY_DST | STORAGE`) so HWRT BLAS reads Stream 0. */
export const SPLIT_VERTEX_STREAM_BUFFER_USAGE = 0x0020 | 0x0008 | 0x0080;

export interface PackedFiveStreamPayload {
  readonly bytes: Uint8Array;
  readonly floatView: Float32Array;
  readonly streams: readonly KernelMeshVertexStreamDesc[];
  readonly vertexLayoutId: number;
  readonly bufferUsage: number;
}

export function srgbChannelToLinear(c: number): number {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function isIntegerByteColor(data: ArrayLike<number>): boolean {
  return data instanceof Uint8Array || data instanceof Uint8ClampedArray;
}

function readColorScale(data: ArrayLike<number>): number {
  if (isIntegerByteColor(data)) return 1 / 255;
  if (data instanceof Uint16Array) return 1 / 65535;
  return 1;
}

export function extractLinearRgbaColors(
  mesh: MeshAsset,
  vertexCount: number,
): Float32Array | undefined {
  const win = meshAttributeWindow(mesh, 'color');
  if (win === undefined || win.count <= 0) return undefined;
  const out = new Float32Array(vertexCount * 4);
  const scale = readColorScale(win.data);
  const srgbBytes = isIntegerByteColor(win.data);
  for (let v = 0; v < vertexCount; v++) {
    const src = win.offset + v * win.stride;
    const rRaw = (win.data[src] ?? 1) * scale;
    const gRaw = win.components >= 2 ? (win.data[src + 1] ?? 1) * scale : rRaw;
    const bRaw = win.components >= 3 ? (win.data[src + 2] ?? 1) * scale : rRaw;
    const aRaw = win.components >= 4 ? (win.data[src + 3] ?? 1) * scale : 1;
    const dst = v * 4;
    out[dst] = srgbBytes ? srgbChannelToLinear(rRaw) : rRaw;
    out[dst + 1] = srgbBytes ? srgbChannelToLinear(gRaw) : gRaw;
    out[dst + 2] = srgbBytes ? srgbChannelToLinear(bRaw) : bRaw;
    out[dst + 3] = Math.max(0, Math.min(1, aRaw));
  }
  return out;
}

const EXTRA_UV_KEYS = ['uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7'] as const;
const EXTRA_UV_LOCS = [
  STANDARD_VERTEX_LOCATIONS.uv1,
  STANDARD_VERTEX_LOCATIONS.uv2,
  STANDARD_VERTEX_LOCATIONS.uv3,
  STANDARD_VERTEX_LOCATIONS.uv4,
  STANDARD_VERTEX_LOCATIONS.uv5,
  STANDARD_VERTEX_LOCATIONS.uv6,
  STANDARD_VERTEX_LOCATIONS.uv7,
] as const;

function packExtraUvStream(
  mesh: MeshAsset,
  vertexCount: number,
  byteOffset: number,
): { readonly bytes: Uint8Array; readonly stream: KernelMeshVertexStreamDesc } | undefined {
  const active: {
    readonly loc: number;
    readonly win: NonNullable<ReturnType<typeof meshAttributeWindow>>;
  }[] = [];
  for (let i = 0; i < EXTRA_UV_KEYS.length; i++) {
    const k = EXTRA_UV_KEYS[i];
    const loc = EXTRA_UV_LOCS[i];
    if (k === undefined || loc === undefined) continue;
    const win = meshAttributeWindow(mesh, k);
    if (win !== undefined && win.count >= vertexCount) active.push({ loc, win });
  }
  if (active.length === 0) return undefined;
  const strideFloats = active.length * 2;
  const floats = new Float32Array(vertexCount * strideFloats);
  for (let v = 0; v < vertexCount; v++) {
    for (let a = 0; a < active.length; a++) {
      const item = active[a];
      if (item === undefined) continue;
      const src = item.win.offset + v * item.win.stride;
      const dst = v * strideFloats + a * 2;
      floats[dst] = item.win.data[src] ?? 0;
      floats[dst + 1] = item.win.data[src + 1] ?? 0;
    }
  }
  return {
    bytes: new Uint8Array(floats.buffer),
    stream: {
      offset: byteOffset,
      size: floats.byteLength,
      arrayStride: strideFloats * 4,
      attributes: active.map((item, idx) => ({
        shaderLocation: item.loc,
        offset: idx * 8,
        format: 'float32x2' as const,
      })),
    },
  };
}

export function packEcsMeshFiveStreams(
  mesh: MeshAsset,
  base12Or20: Float32Array,
  vertexCount: number,
  skinned: boolean,
): PackedFiveStreamPayload {
  const core = skinned
    ? packFiveStreamSkinned36B(base12Or20, vertexCount)
    : packFiveStreamStatic24B(base12Or20, vertexCount);
  const tfWin = meshAttributeWindow(mesh, 'tangentFrame');
  if (tfWin !== undefined && tfWin.count >= vertexCount) {
    const tfStream = core.streams.find((st) => st.attributes.some((a) => a.shaderLocation === 14));
    if (tfStream !== undefined) {
      const dstWords = new Uint32Array(
        core.bytes.buffer,
        core.bytes.byteOffset + tfStream.offset,
        vertexCount,
      );
      for (let v = 0; v < vertexCount; v++) {
        dstWords[v] = (tfWin.data[tfWin.offset + v * tfWin.stride] ?? 0) >>> 0;
      }
    }
  }
  const colors = extractLinearRgbaColors(mesh, vertexCount);
  const streams: KernelMeshVertexStreamDesc[] = [...core.streams];
  const chunks: Uint8Array[] = [core.bytes];
  let cursor = core.bytes.byteLength;
  if (colors !== undefined) {
    const colBytes = new Uint8Array(colors.buffer);
    streams.push({
      offset: cursor,
      size: colBytes.byteLength,
      arrayStride: 16,
      attributes: [
        { shaderLocation: STANDARD_VERTEX_LOCATIONS.color, offset: 0, format: 'float32x4' },
      ],
    });
    chunks.push(colBytes);
    cursor += colBytes.byteLength;
  }
  const uvStream = packExtraUvStream(mesh, vertexCount, cursor);
  if (uvStream !== undefined) {
    streams.push(uvStream.stream);
    chunks.push(uvStream.bytes);
    cursor += uvStream.bytes.byteLength;
  }
  const paddedLen = (cursor + 3) & ~3;
  const merged = new Uint8Array(paddedLen);
  let writeOff = 0;
  for (const c of chunks) {
    merged.set(c, writeOff);
    writeOff += c.byteLength;
  }
  const vertexLayoutId = skinned
    ? VERTEX_LAYOUT_ID_SKINNED_PACKED_36
    : colors !== undefined && uvStream === undefined
      ? VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40
      : VERTEX_LAYOUT_ID_STATIC_PACKED_24;
  return {
    bytes: merged,
    floatView: new Float32Array(merged.buffer, 0, paddedLen >> 2),
    streams,
    vertexLayoutId,
    bufferUsage: SPLIT_VERTEX_STREAM_BUFFER_USAGE,
  };
}

export function isCompressedTangentFrame32Mesh(mesh: MeshAsset): boolean {
  return meshAttributeWindow(mesh, 'tangentFrame') !== undefined;
}

export function hasTangentFrame32VertexStream(
  streams: readonly KernelMeshVertexStreamDesc[] | undefined,
): boolean {
  return streams?.some((s) => s.attributes.some((a) => a.shaderLocation === 14)) === true;
}

export function buildLegacyVertexColorCompanionMesh(
  vcMeshKey: KernelResourceKey,
  asset: MeshAsset,
  meshInput: KernelStandardMeshInput,
): KernelStandardMeshInput {
  const vertexCount = Math.floor(meshInput.vertices.length / 12);
  const legacySplit = packLegacyCompatibleSplitStreams(
    meshInput.vertices,
    vertexCount,
    undefined,
    asset,
  );
  return {
    ...meshInput,
    key: vcMeshKey,
    splitVertexData: legacySplit.splitVertexData,
    vertexStreams: legacySplit.vertexStreams,
  };
}

function writeLegacySplitBaseVertices(
  split: Float32Array,
  base12: Float32Array,
  vertexCount: number,
): void {
  const ntBase = vertexCount * 3;
  const uvBase = vertexCount * 10;
  for (let v = 0; v < vertexCount; v++) {
    const src = v * 12;
    split.set(base12.subarray(src, src + 3), v * 3);
    const ntDst = ntBase + v * 7;
    split.set(base12.subarray(src + 3, src + 6), ntDst);
    split.set(base12.subarray(src + 8, src + 12), ntDst + 3);
    split.set(base12.subarray(src + 6, src + 8), uvBase + v * 2);
  }
}

export function packLegacyCompatibleSplitStreams(
  base12: Float32Array,
  vertexCount: number,
  colors: Float32Array | undefined,
  mesh?: MeshAsset,
): {
  readonly splitVertexData: Float32Array;
  readonly vertexStreams: readonly KernelMeshVertexStreamDesc[];
} {
  const hasColor = colors !== undefined;
  const baseFloats = vertexCount * (hasColor ? 16 : 12);
  const uvStream =
    mesh !== undefined ? packExtraUvStream(mesh, vertexCount, baseFloats * 4) : undefined;
  const extraFloats = uvStream !== undefined ? uvStream.bytes.byteLength >> 2 : 0;
  const split = new Float32Array(baseFloats + extraFloats);
  const colBase = vertexCount * 12;
  writeLegacySplitBaseVertices(split, base12, vertexCount);
  if (colors !== undefined) split.set(colors, colBase);
  if (uvStream !== undefined) {
    new Uint8Array(split.buffer, baseFloats * 4, uvStream.bytes.byteLength).set(uvStream.bytes);
  }
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: vertexCount * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: vertexCount * 12,
      size: vertexCount * 28,
      arrayStride: 28,
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x4' },
      ],
    },
    {
      offset: vertexCount * 40,
      size: vertexCount * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
  ];
  if (hasColor) {
    streams.push({
      offset: vertexCount * 48,
      size: vertexCount * 16,
      arrayStride: 16,
      attributes: [{ shaderLocation: 13, offset: 0, format: 'float32x4' }],
    });
  }
  if (uvStream !== undefined) {
    streams.push(uvStream.stream);
  }
  return { splitVertexData: split, vertexStreams: streams };
}

export function kernelShaderSupportsTangentFrame32(): boolean {
  return WGSL_KERNEL_4BGL_PBR.includes('@location(14)');
}

export { copyMeshAttribute, decodeTangentFrame32, packKernelMeshChannels };
