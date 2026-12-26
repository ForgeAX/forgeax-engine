import {
  packFiveStreamSkinned36B,
  packFiveStreamStatic24B,
  packKernelMeshVertices,
  STANDARD_VERTEX_LOCATIONS,
} from '@forgeax/engine-shader/kernel-srp';
import type { MeshAsset } from '@forgeax/engine-types';
import type { KernelMeshVertexStreamDesc } from '../contract.js';
import {
  VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '../pso-key.js';

export const SPLIT_VERTEX_STREAM_BUFFER_USAGE = 0x0020 | 0x0008 | 0x0080;

export interface KernelMeshAttributeWindowLike {
  readonly data: Float32Array | Uint32Array | Uint16Array | Uint8Array | Int16Array | Int8Array;
  readonly offset: number;
  readonly stride: number;
  readonly components: number;
  readonly count: number;
}

export interface PackedFiveStreamPayload {
  readonly bytes: Uint8Array;
  readonly floatView: Float32Array;
  readonly streams: readonly KernelMeshVertexStreamDesc[];
  readonly vertexLayoutId: number;
  readonly bufferUsage: number;
}

const srgbToLin = (c: number) => {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

const EXTRA_UVS = ['uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7'] as const;
const EXTRA_LOCS = [
  STANDARD_VERTEX_LOCATIONS.uv1,
  STANDARD_VERTEX_LOCATIONS.uv2,
  STANDARD_VERTEX_LOCATIONS.uv3,
  STANDARD_VERTEX_LOCATIONS.uv4,
  STANDARD_VERTEX_LOCATIONS.uv5,
  STANDARD_VERTEX_LOCATIONS.uv6,
  STANDARD_VERTEX_LOCATIONS.uv7,
] as const;

function extractLinearColors(
  w: KernelMeshAttributeWindowLike | undefined,
  srgb: boolean,
  n: number,
): Float32Array | undefined {
  if (!w || w.count < n) return undefined;
  const out = new Float32Array(n * 4);
  const sc = w.data instanceof Uint8Array ? 1 / 255 : w.data instanceof Uint16Array ? 1 / 65535 : 1;
  for (let i = 0; i < n; i++) {
    const s = w.offset + i * w.stride;
    const [r, g, b] = [(w.data[s] ?? 0) * sc, (w.data[s + 1] ?? 0) * sc, (w.data[s + 2] ?? 0) * sc];
    const a = w.components >= 4 ? (w.data[s + 3] ?? 1 / sc) * sc : 1;
    out[i * 4] = srgb ? srgbToLin(r) : r;
    out[i * 4 + 1] = srgb ? srgbToLin(g) : g;
    out[i * 4 + 2] = srgb ? srgbToLin(b) : b;
    out[i * 4 + 3] = a;
  }
  return out;
}

export function meshStreamUvMask(
  streams: readonly KernelMeshVertexStreamDesc[] | undefined,
): number {
  let mask = 0;
  if (streams)
    for (const stream of streams)
      for (const a of stream.attributes) {
        if (
          a.shaderLocation >= STANDARD_VERTEX_LOCATIONS.uv1 &&
          a.shaderLocation <= STANDARD_VERTEX_LOCATIONS.uv7 &&
          a.format === 'float32x2'
        ) {
          mask |= 1 << (a.shaderLocation - STANDARD_VERTEX_LOCATIONS.uv1 + 1);
        }
      }
  return mask;
}

/** The uniform path binds a single interleaved base row in all passes. Only
 * custom surfaces need the packed secondary UV stream in vertex slot 1. */
export function interleavedUvTail(
  vertices: Float32Array,
  packed: {
    readonly skinned: boolean;
    readonly splitVertexData?: Float32Array;
    readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
  },
) {
  const src = packed.splitVertexData;
  const stream = packed.vertexStreams?.find(
    (s) =>
      s.attributes.length &&
      s.attributes.every(
        (a) =>
          a.shaderLocation >= STANDARD_VERTEX_LOCATIONS.uv1 &&
          a.shaderLocation <= STANDARD_VERTEX_LOCATIONS.uv7 &&
          a.format === 'float32x2',
      ),
  );
  if (!src || !stream) return undefined;
  // Skinning already packs this exact prefix and tail.
  if (packed.skinned && stream.offset === vertices.byteLength) return { data: src, stream };
  const data = new Float32Array(vertices.length + stream.size / 4);
  data.set(vertices);
  data.set(src.subarray(stream.offset / 4, (stream.offset + stream.size) / 4), vertices.length);
  return { data, stream: { ...stream, offset: vertices.byteLength } };
}

function packExtraUvStream(
  getWin: (k: string) => KernelMeshAttributeWindowLike | undefined,
  n: number,
  byteOffset: number,
) {
  const act: { loc: number; win: KernelMeshAttributeWindowLike }[] = [];
  for (let i = 0; i < EXTRA_UVS.length; i++) {
    const w = getWin(EXTRA_UVS[i] as string);
    if (w && w.count >= n) act.push({ loc: EXTRA_LOCS[i] as number, win: w });
  }
  if (!act.length) return undefined;
  const [sf, fl] = [act.length * 2, new Float32Array(n * act.length * 2)];
  for (let v = 0; v < n; v++)
    for (let a = 0; a < act.length; a++) {
      const it = act[a];
      if (!it) continue;
      const [s, d] = [it.win.offset + v * it.win.stride, v * sf + a * 2];
      fl[d] = it.win.data[s] ?? 0;
      fl[d + 1] = it.win.data[s + 1] ?? 0;
    }
  return {
    bytes: new Uint8Array(fl.buffer),
    stream: {
      offset: byteOffset,
      size: fl.byteLength,
      arrayStride: sf * 4,
      attributes: act.map((it, ix) => ({
        shaderLocation: it.loc,
        offset: ix * 8,
        format: 'float32x2' as const,
      })),
    },
  };
}

function copyWin(
  w: KernelMeshAttributeWindowLike | undefined,
  n: number,
  comps: 2 | 3,
  defY = 0,
): Float32Array {
  const out = new Float32Array(n * comps);
  if (!w || w.count <= 0) {
    if (defY) for (let i = 0; i < n; i++) out[i * comps + 1] = defY;
    return out;
  }
  for (let i = 0; i < n; i++) {
    const s = w.offset + i * w.stride;
    for (let c = 0; c < comps; c++) out[i * comps + c] = w.data[s + c] ?? 0;
  }
  return out;
}

function isCanonicalInterleaved12(
  mesh: MeshAsset,
  uvChannel: 'uv' | 'uv1',
  pw: KernelMeshAttributeWindowLike,
  nw: KernelMeshAttributeWindowLike | undefined,
  uw: KernelMeshAttributeWindowLike | undefined,
  tw: KernelMeshAttributeWindowLike | undefined,
): boolean {
  if (uvChannel !== 'uv' || pw.data !== mesh.vertices || pw.stride !== 12 || pw.offset !== 0)
    return false;
  if (nw?.data !== mesh.vertices || nw.stride !== 12 || nw.offset !== 3) return false;
  if (uw?.data !== mesh.vertices || uw.stride !== 12 || uw.offset !== 6) return false;
  return tw?.data === mesh.vertices && tw.stride === 12 && tw.offset === 8;
}

function buildPure12Vertices(
  n: number,
  pw: KernelMeshAttributeWindowLike,
  nw: KernelMeshAttributeWindowLike | undefined,
  uw: KernelMeshAttributeWindowLike | undefined,
  tw: KernelMeshAttributeWindowLike | undefined,
  copyAttr: (k: 'normal' | 'tangent') => Float32Array | undefined,
): Float32Array {
  const norms = nw ? copyWin(nw, n, 3, 1) : (copyAttr('normal') ?? copyWin(undefined, n, 3, 1));
  let tangs: Float32Array | undefined;
  if (tw && tw.components >= 4) {
    tangs = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const s = tw.offset + i * tw.stride;
      tangs[i * 4] = tw.data[s] ?? 0;
      tangs[i * 4 + 1] = tw.data[s + 1] ?? 0;
      tangs[i * 4 + 2] = tw.data[s + 2] ?? 0;
      tangs[i * 4 + 3] = tw.data[s + 3] ?? 1;
    }
  } else tangs = copyAttr('tangent');
  return packKernelMeshVertices(copyWin(pw, n, 3), norms, copyWin(uw, n, 2), tangs);
}

function packSkinnedVertices20(
  pure12: Float32Array,
  n: number,
  jw: KernelMeshAttributeWindowLike,
  ww: KernelMeshAttributeWindowLike,
): Float32Array {
  const out20 = new Float32Array(n * 20);
  const sc =
    ww.data instanceof Uint8Array ? 1 / 255 : ww.data instanceof Uint16Array ? 1 / 65535 : 1;
  for (let i = 0; i < n; i++) {
    const [s, d, jb, wb] = [i * 12, i * 20, jw.offset + i * jw.stride, ww.offset + i * ww.stride];
    out20.set(pure12.subarray(s, s + 12), d);
    for (let k = 0; k < 4; k++) out20[d + 12 + k] = jw.data[jb + k] ?? 0;
    const [w0, w1, w2, w3] = [
      (ww.data[wb] ?? 0) * sc,
      (ww.data[wb + 1] ?? 0) * sc,
      (ww.data[wb + 2] ?? 0) * sc,
      (ww.data[wb + 3] ?? 0) * sc,
    ];
    const sum = w0 + w1 + w2 + w3;
    const inv = sum > 1e-6 ? 1 / sum : 0;
    out20[d + 16] = inv > 0 ? w0 * inv : 1;
    out20[d + 17] = w1 * inv;
    out20[d + 18] = w2 * inv;
    out20[d + 19] = w3 * inv;
  }
  return out20;
}

function assemblePackedFiveStreamPayload(
  core: { readonly bytes: Uint8Array; readonly streams: readonly KernelMeshVertexStreamDesc[] },
  n: number,
  getWin: (k: string) => KernelMeshAttributeWindowLike | undefined,
  colors: Float32Array | undefined,
  skinned: boolean,
): PackedFiveStreamPayload {
  const tfw = getWin('tangentFrame');
  if (tfw && tfw.count >= n) {
    const tfs = core.streams.find((st) => st.attributes.some((a) => a.shaderLocation === 14));
    if (tfs) {
      const dst = new Uint32Array(core.bytes.buffer, core.bytes.byteOffset + tfs.offset, n);
      for (let v = 0; v < n; v++) dst[v] = (tfw.data[tfw.offset + v * tfw.stride] ?? 0) >>> 0;
    }
  }
  const streams = [...core.streams];
  const chunks: Uint8Array[] = [core.bytes];
  let cur = core.bytes.byteLength;
  if (colors) {
    const cb = new Uint8Array(colors.buffer);
    streams.push({
      offset: cur,
      size: cb.byteLength,
      arrayStride: 16,
      attributes: [
        { shaderLocation: STANDARD_VERTEX_LOCATIONS.color, offset: 0, format: 'float32x4' },
      ],
    });
    chunks.push(cb);
    cur += cb.byteLength;
  }
  const uvs = packExtraUvStream(getWin, n, cur);
  if (uvs) {
    streams.push(uvs.stream);
    chunks.push(uvs.bytes);
    cur += uvs.bytes.byteLength;
  }
  const pad = (cur + 3) & ~3;
  const merged = new Uint8Array(pad);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  const vertexLayoutId = skinned
    ? VERTEX_LAYOUT_ID_SKINNED_PACKED_36
    : colors && !uvs
      ? VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40
      : VERTEX_LAYOUT_ID_STATIC_PACKED_24;
  return {
    bytes: merged,
    floatView: new Float32Array(merged.buffer, 0, pad >> 2),
    streams,
    vertexLayoutId,
    bufferUsage: SPLIT_VERTEX_STREAM_BUFFER_USAGE,
  };
}

function resolveMeshUvWindow(
  getWin: (k: string) => KernelMeshAttributeWindowLike | undefined,
  uvChannel: 'uv' | 'uv1',
): KernelMeshAttributeWindowLike | undefined {
  return uvChannel === 'uv1' ? (getWin('uv1') ?? getWin('uv')) : getWin('uv');
}

function extractMeshLinearVertexColors(
  mesh: MeshAsset,
  colorWin: KernelMeshAttributeWindowLike | undefined,
  n: number,
): Float32Array | undefined {
  const srgb =
    (mesh as { readonly colorColorSpace?: string }).colorColorSpace === 'srgb' ||
    colorWin?.data instanceof Uint8Array ||
    colorWin?.data instanceof Uint8ClampedArray;
  return extractLinearColors(colorWin, srgb, n);
}

// Preserve all 12 source words, including NaN payloads. Only the legacy input
// carries encoded color in place of the tangent. Leave appended streams alone.
function writeStaticSplitStreams(base12: Float32Array, split: Float32Array, n: number): void {
  const [ntB, uvB] = [n * 3, n * 10];
  const src = new Uint32Array(base12.buffer, base12.byteOffset, base12.length);
  const dst = new Uint32Array(split.buffer, split.byteOffset, n * 12);
  const full = Math.min(n, Math.floor(src.length / 12));
  for (let v = 0; v < full; v++) {
    const s = v * 12;
    const p = v * 3;
    const nt = ntB + v * 7;
    const uv = uvB + v * 2;
    dst[p] = src[s] as number;
    dst[p + 1] = src[s + 1] as number;
    dst[p + 2] = src[s + 2] as number;
    dst[nt] = src[s + 3] as number;
    dst[nt + 1] = src[s + 4] as number;
    dst[nt + 2] = src[s + 5] as number;
    dst[nt + 3] = src[s + 8] as number;
    dst[nt + 4] = src[s + 9] as number;
    dst[nt + 5] = src[s + 10] as number;
    dst[nt + 6] = src[s + 11] as number;
    dst[uv] = src[s + 6] as number;
    dst[uv + 1] = src[s + 7] as number;
  }
  // Match the old clamped copies for a truncated attribute window.
  if (full < n && src.length % 12 !== 0) {
    const s = full * 12;
    dst.set(src.subarray(s, s + 3), full * 3);
    dst.set(src.subarray(s + 3, s + 6), ntB + full * 7);
    dst.set(src.subarray(s + 8, s + 12), ntB + full * 7 + 3);
    dst.set(src.subarray(s + 6, s + 8), uvB + full * 2);
  }
}

export function packKernelMeshFromAttributeWindows(
  mesh: MeshAsset,
  getWin: (k: string) => KernelMeshAttributeWindowLike | undefined,
  copyAttr: (k: 'normal' | 'tangent') => Float32Array | undefined,
  uvChannel: 'uv' | 'uv1' = 'uv',
  preferTangentFrame32 = false,
  includeSplitStreams = true,
): {
  readonly vertices: Float32Array;
  readonly skinned: boolean;
  readonly hasVertexColors: boolean;
  readonly splitVertexData?: Float32Array;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
  readonly packedFiveStreams?: PackedFiveStreamPayload;
} {
  const pw = getWin('position');
  if (!pw || pw.count <= 0)
    return { vertices: mesh.vertices, skinned: false, hasVertexColors: false };
  const [n, nw, tw] = [pw.count, getWin('normal'), getWin('tangent')];
  const uw = resolveMeshUvWindow(getWin, uvChannel);
  const [jw, ww] = [getWin('skinIndex'), getWin('skinWeight')];
  const colors = extractMeshLinearVertexColors(mesh, getWin('color'), n);
  const pure12 = isCanonicalInterleaved12(mesh, uvChannel, pw, nw, uw, tw)
    ? mesh.vertices
    : buildPure12Vertices(n, pw, nw, uw, tw, copyAttr);
  let legacy12 = pure12;
  if (colors !== undefined) {
    legacy12 = pure12.slice();
    writeLinearColorsToBase12(legacy12, n, colors);
  }
  if (jw && ww) {
    const pure20 = packSkinnedVertices20(pure12, n, jw, ww);
    const legacy20 = colors !== undefined ? packSkinnedVertices20(legacy12, n, jw, ww) : pure20;
    if (preferTangentFrame32) {
      const five = assemblePackedFiveStreamPayload(
        packFiveStreamSkinned36B(pure20, n),
        n,
        getWin,
        colors,
        true,
      );
      return {
        vertices: legacy20,
        skinned: true,
        hasVertexColors: colors !== undefined,
        packedFiveStreams: five,
        splitVertexData: five.floatView,
        vertexStreams: five.streams,
      };
    }
    const extra = packExtraUvStream(getWin, n, legacy20.byteLength);
    if (extra) {
      // Keep the 80-byte skin row intact for depth, shadow and motion readers.
      const data = new Float32Array(legacy20.length + extra.bytes.byteLength / 4);
      data.set(legacy20);
      new Uint8Array(data.buffer, legacy20.byteLength).set(extra.bytes);
      return {
        vertices: legacy20,
        skinned: true,
        hasVertexColors: colors !== undefined,
        splitVertexData: data,
        vertexStreams: [
          {
            offset: 0,
            size: legacy20.byteLength,
            arrayStride: 80,
            attributes: [
              {
                shaderLocation: STANDARD_VERTEX_LOCATIONS.position,
                offset: 0,
                format: 'float32x3',
              },
              { shaderLocation: STANDARD_VERTEX_LOCATIONS.normal, offset: 12, format: 'float32x3' },
              { shaderLocation: STANDARD_VERTEX_LOCATIONS.uv0, offset: 24, format: 'float32x2' },
              {
                shaderLocation: STANDARD_VERTEX_LOCATIONS.tangent,
                offset: 32,
                format: 'float32x4',
              },
              {
                shaderLocation: STANDARD_VERTEX_LOCATIONS.skinIndex,
                offset: 48,
                format: 'float32x4',
              },
              {
                shaderLocation: STANDARD_VERTEX_LOCATIONS.skinWeight,
                offset: 64,
                format: 'float32x4',
              },
            ],
          },
          extra.stream,
        ],
      };
    }
    return {
      vertices: legacy20,
      skinned: true,
      hasVertexColors: colors !== undefined,
    };
  }
  if (preferTangentFrame32) {
    const five = assemblePackedFiveStreamPayload(
      packFiveStreamStatic24B(pure12, n),
      n,
      getWin,
      colors,
      false,
    );
    return {
      vertices: legacy12,
      skinned: false,
      hasVertexColors: colors !== undefined,
      packedFiveStreams: five,
      splitVertexData: five.floatView,
      vertexStreams: five.streams,
    };
  }
  if (!includeSplitStreams) {
    return { vertices: legacy12, skinned: false, hasVertexColors: colors !== undefined };
  }
  const [hc, bf] = [colors !== undefined, n * (colors !== undefined ? 16 : 12)];
  const uvs = packExtraUvStream(getWin, n, bf * 4);
  const split = new Float32Array(bf + (uvs ? uvs.bytes.byteLength >> 2 : 0));
  writeStaticSplitStreams(pure12, split, n);
  if (colors) split.set(colors, n * 12);
  if (uvs) new Uint8Array(split.buffer, bf * 4, uvs.bytes.byteLength).set(uvs.bytes);
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: n * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: n * 12,
      size: n * 28,
      arrayStride: 28,
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x4' },
      ],
    },
    {
      offset: n * 40,
      size: n * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
    ...(hc
      ? [
          {
            offset: n * 48,
            size: n * 16,
            arrayStride: 16,
            attributes: [
              {
                shaderLocation: STANDARD_VERTEX_LOCATIONS.color,
                offset: 0,
                format: 'float32x4' as const,
              },
            ],
          },
        ]
      : []),
    ...(uvs ? [uvs.stream] : []),
  ];
  return {
    vertices: legacy12,
    skinned: false,
    hasVertexColors: hc,
    splitVertexData: split,
    vertexStreams: streams,
  };
}

export function writeLinearColorsToBase12(
  base12: Float32Array,
  vertexCount: number,
  linearColors: Float32Array,
): void {
  for (let i = 0; i < vertexCount; i++) {
    const c = i * 4;
    const d = i * 12 + 8;
    base12[d] = linearColors[c] ?? 1;
    base12[d + 1] = linearColors[c + 1] ?? 1;
    base12[d + 2] = linearColors[c + 2] ?? 1;
    base12[d + 3] = 3.0 + Math.max(0, Math.min(1, linearColors[c + 3] ?? 1));
  }
}

export function packDeformableMeshFromAttributeWindows(
  mesh: MeshAsset,
  getWin: (k: string) => KernelMeshAttributeWindowLike | undefined,
  copyAttr: (k: 'normal' | 'tangent') => Float32Array | undefined,
): { readonly restVertices: Float32Array; readonly packedColorSlots?: Float32Array } | undefined {
  const pw = getWin('position');
  if (!pw || pw.count <= 0 || (getWin('skinIndex') && getWin('skinWeight'))) return undefined;
  const n = pw.count;
  const restVertices = isCanonicalInterleaved12(
    mesh,
    'uv',
    pw,
    getWin('normal'),
    getWin('uv'),
    getWin('tangent'),
  )
    ? mesh.vertices
    : buildPure12Vertices(n, pw, getWin('normal'), getWin('uv'), getWin('tangent'), copyAttr);
  const colorWin = getWin('color');
  const srgb =
    (mesh as { readonly colorColorSpace?: string }).colorColorSpace === 'srgb' ||
    colorWin?.data instanceof Uint8Array ||
    colorWin?.data instanceof Uint8ClampedArray;
  const colors = extractLinearColors(colorWin, srgb, n);
  if (!colors) return { restVertices };
  const packedColorSlots = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const c = i * 4;
    packedColorSlots[c] = colors[c] ?? 1;
    packedColorSlots[c + 1] = colors[c + 1] ?? 1;
    packedColorSlots[c + 2] = colors[c + 2] ?? 1;
    packedColorSlots[c + 3] = 3.0 + Math.max(0, Math.min(1, colors[c + 3] ?? 1));
  }
  return { restVertices, packedColorSlots };
}

export function buildLegacyVertexColorCompanionMesh(
  vcMeshKey: import('@forgeax/engine-shader/kernel-srp').KernelResourceKey,
  meshInput: import('@forgeax/engine-shader/kernel-srp').KernelStandardMeshInput & {
    readonly vertexLayoutId?: number;
    readonly vertexBufferUsage?: number;
  },
  getWin?: (k: string) => KernelMeshAttributeWindowLike | undefined,
): import('@forgeax/engine-shader/kernel-srp').KernelStandardMeshInput {
  const base12 = meshInput.vertices;
  const n = Math.floor(base12.length / 12);
  const bf = n * 12;
  const uvs = getWin ? packExtraUvStream(getWin, n, bf * 4) : undefined;
  const split = new Float32Array(bf + (uvs ? uvs.bytes.byteLength >> 2 : 0));
  writeStaticSplitStreams(base12, split, n);
  if (uvs) new Uint8Array(split.buffer, bf * 4, uvs.bytes.byteLength).set(uvs.bytes);
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: n * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: n * 12,
      size: n * 28,
      arrayStride: 28,
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x4' },
      ],
    },
    {
      offset: n * 40,
      size: n * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
    ...(uvs ? [uvs.stream] : []),
  ];
  const { vertexLayoutId: _vl, vertexBufferUsage: _vu, ...rest } = meshInput;
  return {
    ...rest,
    key: vcMeshKey,
    splitVertexData: split,
    vertexStreams: streams,
  };
}

export function patchLegacyVertexColorInterleavedAll(
  dstBase12: Float32Array,
  getColorWin: () => KernelMeshAttributeWindowLike | undefined,
  colorColorSpace?: string,
): void {
  const n = Math.floor(dstBase12.length / 12);
  const cw = getColorWin();
  if (!cw || n <= 0) return;
  const srgb =
    colorColorSpace === 'srgb' ||
    cw.data instanceof Uint8Array ||
    cw.data instanceof Uint8ClampedArray;
  const colors = extractLinearColors(cw, srgb, n);
  if (colors) writeLinearColorsToBase12(dstBase12, n, colors);
}
