import type {
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardTextureInput,
  KernelTextureRegionUpdateInput,
} from '@forgeax/engine-shader/kernel-frame';
import { type TextureAsset, textureFormatBlock } from '@forgeax/engine-types';
import type { TextureId } from '../handles.js';
import type { ExternalTextureSyncHostAdapter } from './external-texture-sync.js';
import type { GpuTextureBakeHostAdapter } from './gpu-texture-sync.js';
import type { AssetChangeLike, AssetRangeLike } from './mesh-ranges.js';
import { decodeKernelTextureAsset } from './scene-helpers.js';

export interface TrackedTextureLayoutMeta {
  readonly width: number;
  readonly height: number;
  readonly layers: number;
  readonly viewDimension: string;
  readonly format: GPUTextureFormat;
  readonly isSrgb: boolean;
  readonly is3d: boolean;
  readonly isCube: boolean;
  readonly mipKind: string;
  readonly mipLevelCount: number;
  readonly alphaCoverageThreshold: number | undefined;
  readonly bytesPerBlock: number;
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly bytesPerRow: number;
  readonly rowsPerImage: number;
  readonly layerByteStride: number;
  readonly mip0ByteLength: number;
  readonly embeddedSamplerSig: string;
}

interface DecodedRegionSpan {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly width: number;
  readonly height: number;
  depth: number;
  readonly byteOffset: number;
  byteLength: number;
  readonly fullLayer: boolean;
}

interface ResolvedRangeRows {
  readonly startGlobalRow: number;
  readonly endGlobalRow: number;
  readonly colBytes: number;
  readonly rowBytes: number;
  readonly x: number;
  readonly width: number;
}

function embeddedSamplerSignature(asset: TextureAsset): string {
  const emb = (asset as { readonly sampler?: Record<string, unknown> | undefined }).sampler;
  if (!emb || typeof emb !== 'object') return '';
  return `${String(emb.addressModeU ?? '')}|${String(emb.addressModeV ?? '')}|${String(emb.magFilter ?? '')}|${String(emb.minFilter ?? '')}|${String(emb.mipmapFilter ?? '')}`;
}

function resolveTrackedTextureLayerCount(
  viewDimension: string,
  extent: Readonly<Record<string, number | undefined>> | undefined,
): number {
  if (viewDimension === '3d') return Math.max(1, extent?.depth ?? 1);
  if (viewDimension === 'cube') return Math.max(1, extent?.layers ?? 6);
  if (viewDimension === '2d-array') return Math.max(1, extent?.layers ?? 1);
  return 1;
}

function resolveTrackedTextureMips(asset: TextureAsset): {
  readonly mipKind: string;
  readonly mipLevelCount: number;
  readonly alphaCoverageThreshold: number | undefined;
} {
  const mipsObj = asset as {
    readonly mips?: {
      readonly kind?: string;
      readonly levelCount?: number;
      readonly alphaCoverageThreshold?: number;
    };
    readonly mipLevelCount?: number;
  };
  const mipKind = mipsObj.mips?.kind ?? 'none';
  const mipLevelCount =
    mipKind === 'packed' ? (mipsObj.mips?.levelCount ?? 1) : (mipsObj.mipLevelCount ?? 1);
  const rawAlphaCov = mipKind === 'generate' ? mipsObj.mips?.alphaCoverageThreshold : undefined;
  const alphaCoverageThreshold =
    typeof rawAlphaCov === 'number' &&
    Number.isFinite(rawAlphaCov) &&
    rawAlphaCov > 0 &&
    rawAlphaCov < 1
      ? rawAlphaCov
      : undefined;
  return { mipKind, mipLevelCount, alphaCoverageThreshold };
}

export function extractTrackedTextureLayoutMeta(
  asset: TextureAsset,
): TrackedTextureLayoutMeta | undefined {
  if (asset.encoding !== undefined) return undefined;
  const sh = asset.shape as {
    readonly viewDimension?: string;
    readonly width?: number;
    readonly height?: number;
    readonly extent?: Readonly<Record<string, number | undefined>>;
  };
  const width = sh.width ?? sh.extent?.width ?? 0;
  const height = sh.height ?? sh.extent?.height ?? 0;
  if (width <= 0 || height <= 0) return undefined;
  const viewDimension = sh.viewDimension ?? '2d';
  const isCube = viewDimension === 'cube';
  const is3d = viewDimension === '3d';
  const layers = resolveTrackedTextureLayerCount(viewDimension, sh.extent);
  const format = asset.format as GPUTextureFormat;
  const block = textureFormatBlock(format);
  if (!block || block.bytesPerBlock <= 0 || block.blockWidth <= 0 || block.blockHeight <= 0) {
    return undefined;
  }
  const bytesPerRow = Math.ceil(width / block.blockWidth) * block.bytesPerBlock;
  const rowsPerImage = Math.ceil(height / block.blockHeight);
  const layerByteStride = bytesPerRow * rowsPerImage;
  const mip0ByteLength = layerByteStride * layers;
  if (asset.data.byteLength < mip0ByteLength) return undefined;
  const { mipKind, mipLevelCount, alphaCoverageThreshold } = resolveTrackedTextureMips(asset);
  return {
    width,
    height,
    layers,
    viewDimension,
    format,
    isSrgb: asset.colorSpace === 'srgb',
    is3d,
    isCube,
    mipKind,
    mipLevelCount,
    alphaCoverageThreshold,
    bytesPerBlock: block.bytesPerBlock,
    blockWidth: block.blockWidth,
    blockHeight: block.blockHeight,
    bytesPerRow,
    rowsPerImage,
    layerByteStride,
    mip0ByteLength,
    embeddedSamplerSig: embeddedSamplerSignature(asset),
  };
}

export function matchesTrackedTextureLayout(
  asset: TextureAsset,
  meta: TrackedTextureLayoutMeta,
): boolean {
  const next = extractTrackedTextureLayoutMeta(asset);
  if (next === undefined) return false;
  return (
    next.width === meta.width &&
    next.height === meta.height &&
    next.layers === meta.layers &&
    next.viewDimension === meta.viewDimension &&
    next.format === meta.format &&
    next.isSrgb === meta.isSrgb &&
    next.mipKind === meta.mipKind &&
    next.mipLevelCount === meta.mipLevelCount &&
    next.alphaCoverageThreshold === meta.alphaCoverageThreshold &&
    next.embeddedSamplerSig === meta.embeddedSamplerSig
  );
}

function resolveRangeRowBytes(
  r: AssetRangeLike,
  meta: TrackedTextureLayoutMeta,
): number | undefined {
  if (r.rowBytes !== undefined) {
    if (
      !Number.isSafeInteger(r.rowBytes) ||
      r.rowBytes <= 0 ||
      r.rowBytes > meta.bytesPerRow ||
      r.rowBytes % meta.bytesPerBlock !== 0
    ) {
      return undefined;
    }
    return r.rowBytes;
  }
  if (r.byteLength <= meta.bytesPerRow) {
    return r.byteLength % meta.bytesPerBlock === 0 ? r.byteLength : undefined;
  }
  if (
    r.byteStride === undefined &&
    r.byteOffset % meta.bytesPerRow === 0 &&
    r.byteLength % meta.bytesPerRow === 0
  ) {
    return meta.bytesPerRow;
  }
  return undefined;
}

function resolveRangeRows(
  r: AssetRangeLike,
  meta: TrackedTextureLayoutMeta,
): ResolvedRangeRows | undefined {
  if (r.path.length !== 1 || r.path[0] !== 'data') return undefined;
  if (
    !Number.isSafeInteger(r.byteOffset) ||
    !Number.isSafeInteger(r.byteLength) ||
    r.byteOffset < 0 ||
    r.byteLength <= 0 ||
    r.byteOffset + r.byteLength > meta.mip0ByteLength
  ) {
    return undefined;
  }
  const byteStride = r.byteStride ?? meta.bytesPerRow;
  if (byteStride !== meta.bytesPerRow) return undefined;
  const rowBytes = resolveRangeRowBytes(r, meta);
  if (rowBytes === undefined) return undefined;
  const startGlobalRow = Math.floor(r.byteOffset / meta.bytesPerRow);
  const colBytes = r.byteOffset - startGlobalRow * meta.bytesPerRow;
  if (colBytes % meta.bytesPerBlock !== 0 || colBytes + rowBytes > meta.bytesPerRow) {
    return undefined;
  }
  const blockRows = (r.byteLength - rowBytes) / byteStride + 1;
  if (!Number.isSafeInteger(blockRows) || blockRows <= 0) return undefined;
  const endGlobalRow = startGlobalRow + blockRows;
  if (endGlobalRow > meta.rowsPerImage * meta.layers) return undefined;
  const x = (colBytes / meta.bytesPerBlock) * meta.blockWidth;
  const width = Math.min(meta.width - x, (rowBytes / meta.bytesPerBlock) * meta.blockWidth);
  if (width <= 0 || width % meta.blockWidth !== 0) return undefined;
  return { startGlobalRow, endGlobalRow, colBytes, rowBytes, x, width };
}

/**
 * Splits a resolved global-row range at exact layer boundaries so ranges merged across
 * adjacent layers by `AssetRecords.changed()` become valid per-layer region spans.
 */
function splitRangeAcrossLayers(
  rows: ResolvedRangeRows,
  meta: TrackedTextureLayoutMeta,
  out: DecodedRegionSpan[],
): boolean {
  let curRow = rows.startGlobalRow;
  while (curRow < rows.endGlobalRow) {
    const z = Math.floor(curRow / meta.rowsPerImage);
    if (z >= meta.layers) return false;
    const rowBlockY = curRow - z * meta.rowsPerImage;
    const layerEndRow = (z + 1) * meta.rowsPerImage;
    const chunkRows = Math.min(rows.endGlobalRow, layerEndRow) - curRow;
    const y = rowBlockY * meta.blockHeight;
    const height = Math.min(meta.height - y, chunkRows * meta.blockHeight);
    if (height <= 0 || height % meta.blockHeight !== 0) return false;
    const chunkByteOffset = curRow * meta.bytesPerRow + rows.colBytes;
    const chunkByteLength = (chunkRows - 1) * meta.bytesPerRow + rows.rowBytes;
    out.push({
      x: rows.x,
      y,
      z,
      width: rows.width,
      height,
      depth: 1,
      byteOffset: chunkByteOffset,
      byteLength: chunkByteLength,
      fullLayer:
        rows.x === 0 &&
        y === 0 &&
        rows.width === meta.width &&
        height === meta.height &&
        rows.rowBytes === meta.bytesPerRow &&
        chunkRows === meta.rowsPerImage,
    });
    curRow += chunkRows;
  }
  return true;
}

function coalesceDecodedSpans(
  decoded: readonly DecodedRegionSpan[],
  layerByteStride: number,
): DecodedRegionSpan[] {
  const fullSpans: DecodedRegionSpan[] = [];
  const partialSpans: DecodedRegionSpan[] = [];
  for (let i = 0; i < decoded.length; i++) {
    const span = decoded[i];
    if (span === undefined) continue;
    if (span.fullLayer) fullSpans.push(span);
    else partialSpans.push(span);
  }
  const mergedFull: DecodedRegionSpan[] = [];
  const coveredLayers = new Set<number>();
  if (fullSpans.length > 0) {
    fullSpans.sort((a, b) => a.z - b.z);
    for (let i = 0; i < fullSpans.length; i++) {
      const span = fullSpans[i] as DecodedRegionSpan;
      coveredLayers.add(span.z);
      const prev = mergedFull[mergedFull.length - 1];
      if (prev !== undefined && span.z <= prev.z + prev.depth - 1) continue;
      if (prev !== undefined && span.z === prev.z + prev.depth) {
        prev.depth += 1;
        prev.byteLength += layerByteStride;
      } else {
        mergedFull.push({ ...span });
      }
    }
  }
  for (let i = 0; i < partialSpans.length; i++) {
    const partial = partialSpans[i] as DecodedRegionSpan;
    if (!coveredLayers.has(partial.z)) mergedFull.push(partial);
  }
  return mergedFull;
}

function swizzleBgraSlice(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.byteLength);
  for (let i = 0; i < src.byteLength; i += 4) {
    out[i] = src[i + 2] ?? 0;
    out[i + 1] = src[i + 1] ?? 0;
    out[i + 2] = src[i] ?? 0;
    out[i + 3] = src[i + 3] ?? 255;
  }
  return out;
}

export function buildTextureRegionUpdatesFromRanges(
  asset: TextureAsset,
  change: AssetChangeLike,
  meta: TrackedTextureLayoutMeta,
): readonly KernelTextureRegionUpdateInput[] | undefined {
  if (change.removed || change.fields.length > 0 || change.ranges.length === 0) return undefined;
  if (!matchesTrackedTextureLayout(asset, meta)) return undefined;

  const decoded: DecodedRegionSpan[] = [];
  for (let i = 0; i < change.ranges.length; i++) {
    const r = change.ranges[i];
    if (r === undefined) return undefined;
    const rows = resolveRangeRows(r, meta);
    if (rows === undefined || !splitRangeAcrossLayers(rows, meta, decoded)) return undefined;
  }
  if (decoded.length === 0) return undefined;

  const merged = coalesceDecodedSpans(decoded, meta.layerByteStride);
  const isBgra = String(meta.format).startsWith('bgra8unorm');
  const updates: KernelTextureRegionUpdateInput[] = [];
  for (let i = 0; i < merged.length; i++) {
    const m = merged[i] as DecodedRegionSpan;
    const rawSlice = asset.data.subarray(m.byteOffset, m.byteOffset + m.byteLength);
    updates.push({
      data: isBgra ? swizzleBgraSlice(rawSlice) : rawSlice,
      offset: 0,
      bytesPerRow: meta.bytesPerRow,
      rowsPerImage: meta.rowsPerImage,
      origin: [m.x, m.y, m.z],
      size: [m.width, m.height, m.depth],
    });
  }
  return updates;
}

export function isolateBorrowedTextureInput(
  decoded: KernelStandardTextureInput,
  texAsset: TextureAsset,
  borrowed: boolean,
): KernelStandardTextureInput {
  if (!borrowed || decoded.data === undefined || decoded.data.buffer !== texAsset.data.buffer) {
    return decoded;
  }
  const copied =
    decoded.data instanceof Uint8Array
      ? decoded.data.slice()
      : new Uint8Array(
          decoded.data.buffer,
          decoded.data.byteOffset,
          decoded.data.byteLength,
        ).slice();
  return { ...decoded, data: copied };
}

export function tryUpdateTrackedTextureInPlace(
  source: KernelSceneSource,
  trackedTextureMeta: Map<number, TrackedTextureLayoutMeta>,
  textureRevs: Map<number, number>,
  key: number,
  rev: number,
  texAsset: TextureAsset,
  change: AssetChangeLike,
  borrowed: boolean,
): boolean {
  const updateRegion = source.updateTextureRegion;
  if (typeof updateRegion !== 'function') return false;
  const meta = trackedTextureMeta.get(key);
  if (meta === undefined) return false;
  const regions = buildTextureRegionUpdatesFromRanges(texAsset, change, meta);
  if (regions === undefined || regions.length === 0) {
    trackedTextureMeta.delete(key);
    return false;
  }
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    if (r === undefined) {
      trackedTextureMeta.delete(key);
      return false;
    }
    const payload =
      borrowed && r.data.buffer === texAsset.data.buffer ? { ...r, data: r.data.slice() } : r;
    const res = updateRegion.call(source, key, payload);
    if (!res.ok || !res.value) {
      trackedTextureMeta.delete(key);
      return false;
    }
  }
  textureRevs.set(key, rev);
  return true;
}

export function reuploadDecodedTrackedTexture(
  source: KernelSceneSource,
  trackedTextureMeta: Map<number, TrackedTextureLayoutMeta>,
  textureRevs: Map<number, number>,
  placeholderEncodedTextures: Map<number, number>,
  decodedKtx2: Map<number, unknown>,
  syncEmbeddedSampler: (key: number, rev: number, asset: TextureAsset) => void,
  key: number,
  rev: number,
  previous: number | undefined,
  texAsset: TextureAsset,
  borrowed: boolean,
): { readonly key: KernelResourceKey | undefined; readonly recreated: boolean } {
  trackedTextureMeta.delete(key);
  const decoded = decodeKernelTextureAsset(key, texAsset);
  if (!decoded) return { key: undefined, recreated: false };
  const upload = isolateBorrowedTextureInput(decoded, texAsset, borrowed);
  const hadExisting = textureRevs.has(key);
  if (hadExisting) source.removeTexture?.(key);
  if (!source.ensureTexture(upload).ok) {
    if (hadExisting) {
      textureRevs.delete(key);
      placeholderEncodedTextures.delete(key);
      decodedKtx2.delete(key);
    }
    return { key: undefined, recreated: hadExisting };
  }
  textureRevs.set(key, rev);
  const nextMeta = extractTrackedTextureLayoutMeta(texAsset);
  if (nextMeta !== undefined) trackedTextureMeta.set(key, nextMeta);
  placeholderEncodedTextures.delete(key);
  decodedKtx2.delete(key);
  syncEmbeddedSampler(key, rev, texAsset);
  return { key, recreated: previous !== undefined };
}

export function bindRendererTextureHosts(
  core:
    | {
        readonly setExternalTextureHost: (host: ExternalTextureSyncHostAdapter) => void;
        readonly setGpuTextureHost: (host: GpuTextureBakeHostAdapter) => void;
      }
    | undefined,
  renderer: {
    readonly registerExternalTexture: (k: KernelResourceKey, id: TextureId) => void;
    readonly unregisterExternalTexture: (k: KernelResourceKey) => boolean;
    readonly registerFeature: GpuTextureBakeHostAdapter['installKernelFeature'];
    readonly unregisterFeature: GpuTextureBakeHostAdapter['uninstallKernelFeature'];
    readonly supportsCompute?: boolean;
    readonly supportsScene4Bgl?: boolean;
    readonly kernel?: {
      readonly assets?: unknown;
      readonly supportsCompute?: boolean | (() => boolean);
      readonly capabilities?: { readonly compute?: boolean };
    };
  },
): void {
  const kernel = renderer.kernel;
  if (!core || !kernel?.assets) return;
  const kComp =
    typeof kernel.supportsCompute === 'function'
      ? kernel.supportsCompute()
      : typeof kernel.supportsCompute === 'boolean'
        ? kernel.supportsCompute
        : kernel.capabilities?.compute;
  const supportsCompute = renderer.supportsCompute ?? kComp ?? renderer.supportsScene4Bgl;
  const extHost = {
    assets: kernel.assets as GpuTextureBakeHostAdapter['assets'],
    registerExternalTexture: (k: KernelResourceKey, id: TextureId) =>
      renderer.registerExternalTexture(k, id),
    unregisterExternalTexture: (k: KernelResourceKey) => renderer.unregisterExternalTexture(k),
  };
  core.setExternalTextureHost(extHost);
  core.setGpuTextureHost({
    ...extHost,
    supportsCompute,
    installKernelFeature: (f) => renderer.registerFeature(f),
    uninstallKernelFeature: (n) => renderer.unregisterFeature(n),
  });
}
