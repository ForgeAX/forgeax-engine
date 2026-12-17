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
  packKernelMeshVertices,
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

function copyWindowVec3(
  win: ReturnType<typeof meshAttributeWindow>,
  vertexCount: number,
  fallbackY: number,
): Float32Array {
  const out = new Float32Array(vertexCount * 3);
  if (win === undefined) {
    if (fallbackY !== 0) {
      for (let i = 0; i < vertexCount; i++) out[i * 3 + 1] = fallbackY;
    }
    return out;
  }
  const { data, offset, stride } = win;
  for (let i = 0; i < vertexCount; i++) {
    const base = offset + i * stride;
    out[i * 3] = data[base] ?? 0;
    out[i * 3 + 1] = data[base + 1] ?? fallbackY;
    out[i * 3 + 2] = data[base + 2] ?? 0;
  }
  return out;
}

function copyWindowVec2(
  win: ReturnType<typeof meshAttributeWindow>,
  vertexCount: number,
): Float32Array {
  const out = new Float32Array(vertexCount * 2);
  if (win === undefined) return out;
  const { data, offset, stride } = win;
  for (let i = 0; i < vertexCount; i++) {
    const base = offset + i * stride;
    out[i * 2] = data[base] ?? 0;
    out[i * 2 + 1] = data[base + 1] ?? 0;
  }
  return out;
}

function isKernel12FloatInterleaved(
  verts: Float32Array,
  posWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
  normWin: ReturnType<typeof meshAttributeWindow>,
  uvWin: ReturnType<typeof meshAttributeWindow>,
  tanWin: ReturnType<typeof meshAttributeWindow>,
): boolean {
  return (
    posWin.data === verts &&
    posWin.stride === 12 &&
    posWin.offset === 0 &&
    normWin !== undefined &&
    normWin.data === verts &&
    normWin.stride === 12 &&
    normWin.offset === 3 &&
    uvWin !== undefined &&
    uvWin.data === verts &&
    uvWin.stride === 12 &&
    uvWin.offset === 6 &&
    tanWin !== undefined &&
    tanWin.data === verts &&
    tanWin.stride === 12 &&
    tanWin.offset === 8
  );
}

function readWeightScale(data: ArrayLike<number>): number {
  if (data instanceof Uint8Array) return 1 / 255;
  if (data instanceof Uint16Array) return 1 / 65535;
  return 1;
}

export function packSkinnedVertices20(
  base12: Float32Array,
  vertexCount: number,
  jointWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
  weightWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
): Float32Array {
  const out = new Float32Array(vertexCount * 20);
  const jData = jointWin.data;
  const wData = weightWin.data;
  const wScale = readWeightScale(wData);
  for (let i = 0; i < vertexCount; i++) {
    const src12 = i * 12;
    const dst = i * 20;
    for (let k = 0; k < 12; k++) out[dst + k] = base12[src12 + k] ?? 0;
    const jb = jointWin.offset + i * jointWin.stride;
    out[dst + 12] = jData[jb] ?? 0;
    out[dst + 13] = jData[jb + 1] ?? 0;
    out[dst + 14] = jData[jb + 2] ?? 0;
    out[dst + 15] = jData[jb + 3] ?? 0;
    const wb = weightWin.offset + i * weightWin.stride;
    const w0 = (wData[wb] ?? 0) * wScale;
    const w1 = (wData[wb + 1] ?? 0) * wScale;
    const w2 = (wData[wb + 2] ?? 0) * wScale;
    const w3 = (wData[wb + 3] ?? 0) * wScale;
    const wSum = w0 + w1 + w2 + w3;
    const invSum = wSum > 1e-6 ? 1 / wSum : 0;
    out[dst + 16] = invSum > 0 ? w0 * invSum : 1;
    out[dst + 17] = invSum > 0 ? w1 * invSum : 0;
    out[dst + 18] = invSum > 0 ? w2 * invSum : 0;
    out[dst + 19] = invSum > 0 ? w3 * invSum : 0;
  }
  return out;
}

export function writeLinearColorsToBase12(
  base12: Float32Array,
  vertexCount: number,
  linearColors: Float32Array,
): void {
  for (let i = 0; i < vertexCount; i++) {
    const cSrc = i * 4;
    const dst = i * 12 + 8;
    base12[dst] = linearColors[cSrc] ?? 1;
    base12[dst + 1] = linearColors[cSrc + 1] ?? 1;
    base12[dst + 2] = linearColors[cSrc + 2] ?? 1;
    base12[dst + 3] = 3.0 + Math.max(0, Math.min(1, linearColors[cSrc + 3] ?? 1));
  }
}

function writeTangentsToBase12(
  base12: Float32Array,
  vertexCount: number,
  tanWin: ReturnType<typeof meshAttributeWindow>,
): void {
  if (tanWin === undefined || tanWin.count <= 0) return;
  for (let i = 0; i < vertexCount; i++) {
    const tSrc = tanWin.offset + i * tanWin.stride;
    const dst = i * 12 + 8;
    base12[dst] = tanWin.data[tSrc] ?? 1;
    base12[dst + 1] = tanWin.data[tSrc + 1] ?? 0;
    base12[dst + 2] = tanWin.data[tSrc + 2] ?? 0;
    base12[dst + 3] = tanWin.components >= 4 ? (tanWin.data[tSrc + 3] ?? 1) : 1;
  }
}

export function unpackPureTangentBase12(
  mesh: MeshAsset,
  posWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
  normWin: ReturnType<typeof meshAttributeWindow>,
  uvWin: ReturnType<typeof meshAttributeWindow>,
  tanWin: ReturnType<typeof meshAttributeWindow>,
  uvChannel: 'uv' | 'uv1',
): Float32Array {
  if (
    uvChannel === 'uv' &&
    isKernel12FloatInterleaved(mesh.vertices, posWin, normWin, uvWin, tanWin)
  ) {
    return mesh.vertices;
  }
  const vertexCount = posWin.count;
  const positions = copyWindowVec3(posWin, vertexCount, 0);
  const unpackedNormals =
    normWin === undefined && mesh.attributes.tangentFrame !== undefined
      ? copyMeshAttribute(mesh, 'normal')
      : undefined;
  const normals =
    unpackedNormals instanceof Float32Array && unpackedNormals.length >= vertexCount * 3
      ? unpackedNormals
      : copyWindowVec3(normWin, vertexCount, 1);
  const unpackedTangents =
    tanWin === undefined && mesh.attributes.tangentFrame !== undefined
      ? copyMeshAttribute(mesh, 'tangent')
      : undefined;
  const effectiveTanWin =
    unpackedTangents instanceof Float32Array && unpackedTangents.length >= vertexCount * 4
      ? { data: unpackedTangents, offset: 0, stride: 4, components: 4, count: vertexCount }
      : tanWin;
  const base12 = packKernelMeshVertices(positions, normals, copyWindowVec2(uvWin, vertexCount));
  writeTangentsToBase12(base12, vertexCount, effectiveTanWin as typeof tanWin);
  return base12;
}

/**
 * Pack a mesh asset for Cloth/Flesh deformation: provides pure-tangent rest vertices
 * plus optional encoded linear vertex-color slots (`[r, g, b, 3.0 + a]`).
 */
export function packDeformableMeshVerticesFromAsset(asset: MeshAsset):
  | {
      readonly restVertices: Float32Array;
      readonly packedColorSlots?: Float32Array;
    }
  | undefined {
  const posWin = meshAttributeWindow(asset, 'position');
  if (posWin === undefined || posWin.count <= 0) return undefined;
  if (
    meshAttributeWindow(asset, 'skinIndex') !== undefined &&
    meshAttributeWindow(asset, 'skinWeight') !== undefined
  ) {
    return undefined;
  }
  const vertexCount = posWin.count;
  const restVertices = unpackPureTangentBase12(
    asset,
    posWin,
    meshAttributeWindow(asset, 'normal'),
    meshAttributeWindow(asset, 'uv'),
    meshAttributeWindow(asset, 'tangent'),
    'uv',
  );
  const linearColors = extractLinearRgbaColors(asset, vertexCount);
  if (linearColors === undefined) return { restVertices };
  const packedColorSlots = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const c = i * 4;
    packedColorSlots[c] = linearColors[c] ?? 1;
    packedColorSlots[c + 1] = linearColors[c + 1] ?? 1;
    packedColorSlots[c + 2] = linearColors[c + 2] ?? 1;
    packedColorSlots[c + 3] = 3.0 + Math.max(0, Math.min(1, linearColors[c + 3] ?? 1));
  }
  return { restVertices, packedColorSlots };
}
