import {
  decodeImage,
  decodeToRgba8,
  extractTile,
  type FloatImage,
  formatInfo,
  type ImageStats,
  imageStats,
  toRgba8,
} from '@forgeax/engine-rhi-debug';

export type TextureZoom = 'fit' | number;
export type TextureAspectOptions = readonly [GPUTextureAspect, ...GPUTextureAspect[]];
export type TextureTonemap = 'clamp' | 'auto' | 'reinhard';
export type TextureChannel = 'rgb' | 'r' | 'g' | 'b' | 'a' | 'luma' | 'velocity-r32u';

export const MIN_EXPOSURE_EV = -8;
export const MAX_EXPOSURE_EV = 8;

export interface TextureViewState {
  readonly mipLevel: number;
  readonly arrayLayer: number;
  readonly aspect: GPUTextureAspect;
  readonly zoom: TextureZoom;
  readonly tonemap: TextureTonemap;
  readonly exposureEv: number;
  readonly channel: TextureChannel;
  readonly highlightNonFinite: boolean;
  readonly tileEnabled: boolean;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly tileIndex: number;
}

export const DEFAULT_TEXTURE_VIEW_STATE: TextureViewState = {
  mipLevel: 0,
  arrayLayer: 0,
  aspect: 'all',
  zoom: 'fit',
  tonemap: 'clamp',
  exposureEv: 0,
  channel: 'rgb',
  highlightNonFinite: true,
  tileEnabled: false,
  tileWidth: 8,
  tileHeight: 8,
  tileIndex: 0,
};

export interface DecodedTextureReadback {
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
  readonly aspect: GPUTextureAspect;
}

export interface ProjectedTexturePreview {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray<ArrayBuffer>;
  readonly sourceImage: FloatImage | null;
  readonly stats: ImageStats | null;
  readonly tileError: string | null;
}

export interface TexelHoverSample {
  readonly x: number;
  readonly y: number;
  readonly rgba8: readonly [number, number, number, number];
  readonly floatRgba: readonly [number, number, number, number] | null;
}

export type ReadbackValueDomain = 'linear-hdr' | 'depth-stencil' | 'integer' | 'unorm-srgb';

/** Classify the numeric/color domain of a texture readback format. */
export function classifyReadbackDomain(format: string | null): ReadbackValueDomain {
  if (format === null) return 'unorm-srgb';
  if (format.startsWith('depth') || format === 'stencil8') return 'depth-stencil';
  const info = formatInfo(format);
  if (info?.channelType === 'uint' || info?.channelType === 'sint') return 'integer';
  if (
    info?.channelType === 'float' ||
    format.includes('float') ||
    format.startsWith('rg11b10') ||
    format.startsWith('rgb9e5')
  ) {
    return 'linear-hdr';
  }
  return 'unorm-srgb';
}

/** Read a single texel sample (display RGBA8 + raw float RGBA when available) at integer `(x, y)`. */
export function readTexelSample(
  preview: ProjectedTexturePreview,
  x: number,
  y: number,
): TexelHoverSample {
  const cx = Math.min(preview.width - 1, Math.max(0, Math.floor(x)));
  const cy = Math.min(preview.height - 1, Math.max(0, Math.floor(y)));
  const offset = (cy * preview.width + cx) * 4;
  const rgba8: [number, number, number, number] = [
    preview.rgba[offset] ?? 0,
    preview.rgba[offset + 1] ?? 0,
    preview.rgba[offset + 2] ?? 0,
    preview.rgba[offset + 3] ?? 0,
  ];
  const src = preview.sourceImage?.data;
  const floatRgba: [number, number, number, number] | null =
    src === undefined
      ? null
      : [src[offset] ?? 0, src[offset + 1] ?? 0, src[offset + 2] ?? 0, src[offset + 3] ?? 0];
  return { x: cx, y: cy, rgba8, floatRgba };
}

/** Map a pointer position inside an element box (respecting `object-fit: contain`) to texel coordinates. */
export function pointerToTexelCoords(input: {
  readonly clientX: number;
  readonly clientY: number;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly objectFitContain: boolean;
}): { readonly x: number; readonly y: number } | null {
  const { clientX, clientY, rect, imageWidth, imageHeight, objectFitContain } = input;
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return null;
  }
  let contentLeft = rect.left;
  let contentTop = rect.top;
  let contentWidth = rect.width;
  let contentHeight = rect.height;
  if (objectFitContain) {
    const scale = Math.min(rect.width / imageWidth, rect.height / imageHeight);
    contentWidth = imageWidth * scale;
    contentHeight = imageHeight * scale;
    contentLeft = rect.left + (rect.width - contentWidth) / 2;
    contentTop = rect.top + (rect.height - contentHeight) / 2;
  }
  const u = (clientX - contentLeft) / contentWidth;
  const v = (clientY - contentTop) / contentHeight;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  return {
    x: Math.min(imageWidth - 1, Math.max(0, Math.floor(u * imageWidth))),
    y: Math.min(imageHeight - 1, Math.max(0, Math.floor(v * imageHeight))),
  };
}

export interface FormattedImageStats {
  readonly min: string;
  readonly mean: string;
  readonly max: string;
  readonly nonFinite: number;
}

/** Return only aspects that the core readback matrix accepts for this texture format. */
export function textureAspectOptions(format: string | null): TextureAspectOptions {
  if (format?.endsWith('-stencil8')) return ['depth-only', 'stencil-only'];
  if (format?.startsWith('depth')) return ['depth-only'];
  return ['all'];
}

export interface TextureDescriptorFacts {
  readonly dimension: string;
  readonly format: string | null;
  readonly width: number;
  readonly height: number;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
}

export function textureDescriptorFacts(descriptor: unknown): TextureDescriptorFacts {
  if (descriptor === null || typeof descriptor !== 'object') return unknownTextureFacts();
  const outer = descriptor as Record<string, unknown>;
  const value =
    outer.desc !== null && typeof outer.desc === 'object'
      ? (outer.desc as Record<string, unknown>)
      : outer;
  const size = value.size;
  const dimensions = Array.isArray(size)
    ? size
    : size !== null && typeof size === 'object'
      ? [
          (size as Record<string, unknown>).width,
          (size as Record<string, unknown>).height,
          (size as Record<string, unknown>).depthOrArrayLayers,
        ]
      : [];
  return {
    dimension: typeof value.dimension === 'string' ? value.dimension : '2d',
    format: typeof value.format === 'string' ? value.format : null,
    width: positiveInteger(dimensions[0], 1),
    height: positiveInteger(dimensions[1], 1),
    arrayLayerCount: positiveInteger(dimensions[2], 1),
    mipLevelCount: positiveInteger(value.mipLevelCount, 1),
  };
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function unknownTextureFacts(): TextureDescriptorFacts {
  return {
    dimension: '2d',
    format: null,
    width: 1,
    height: 1,
    arrayLayerCount: 1,
    mipLevelCount: 1,
  };
}

const SCENE_VELOCITY_BIAS = 32767 / 65535;
const SCENE_VELOCITY_SCALE = 0.2495;
const SCENE_VELOCITY_INVALID_MOTION = 0xffffffff;

/**
 * Unpack ForgeaX's `r32uint` sceneVelocity buffer (signed-sqrt `pack2x16unorm`
 * transfer, `0` = static zero, `0xffffffff` = invalid motion) into a raw float RGBA
 * image `[vx, vy, hypot(vx, vy), 1]` (or `[NaN, NaN, NaN, 1]` on invalid motion).
 */
export function decodeVelocityR32Uint(
  bytes: Uint8Array,
  width: number,
  height: number,
): FloatImage | null {
  const texelCount = width * height;
  if (width < 1 || height < 1 || bytes.byteLength < texelCount * 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const data = new Float32Array(texelCount * 4);
  for (let i = 0; i < texelCount; i++) {
    const word = view.getUint32(i * 4, true);
    const offset = i * 4;
    if (word === 0) {
      data[offset] = 0;
      data[offset + 1] = 0;
      data[offset + 2] = 0;
      data[offset + 3] = 1;
    } else if (word === SCENE_VELOCITY_INVALID_MOTION) {
      data[offset] = Number.NaN;
      data[offset + 1] = Number.NaN;
      data[offset + 2] = Number.NaN;
      data[offset + 3] = 1;
    } else {
      const cx = ((word & 0xffff) / 65535 - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
      const cy = (((word >>> 16) & 0xffff) / 65535 - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
      const vx = cx * Math.abs(cx) * 0.25;
      const vy = cy * Math.abs(cy) * -0.25;
      data[offset] = vx;
      data[offset + 1] = vy;
      data[offset + 2] = Math.hypot(vx, vy);
      data[offset + 3] = 1;
    }
  }
  return { width, height, data };
}

function resolveDecodePlaneFormat(format: string, aspect: GPUTextureAspect): string | null {
  if (format === 'stencil8') return 'r8uint';
  if (format.startsWith('depth')) {
    const combined = format.endsWith('-stencil8');
    if (combined && aspect === 'all') return null;
    if (!combined && aspect === 'stencil-only') return null;
    return aspect === 'stencil-only' ? 'r8uint' : 'r32float';
  }
  return format;
}

function decodeReadbackFloatImage(
  readback: DecodedTextureReadback,
  channel: TextureChannel,
): { readonly image: FloatImage; readonly integerChannel: boolean } | null {
  if (channel === 'velocity-r32u' && readback.format === 'r32uint') {
    const velocity = decodeVelocityR32Uint(readback.bytes, readback.width, readback.height);
    return velocity === null ? null : { image: velocity, integerChannel: false };
  }
  const planeFormat = resolveDecodePlaneFormat(readback.format, readback.aspect);
  if (planeFormat === null) return null;
  const decoded = decodeImage(readback.bytes, {
    format: planeFormat,
    width: readback.width,
    height: readback.height,
  });
  if (!decoded.ok) return null;
  const info = formatInfo(planeFormat);
  const integerChannel = info?.channelType === 'uint' || info?.channelType === 'sint';
  return { image: decoded.value, integerChannel };
}

function projectChannelImage(image: FloatImage, channel: TextureChannel): FloatImage {
  if (channel === 'rgb') return image;
  const { data } = image;
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] as number;
    const g = data[i + 1] as number;
    const b = data[i + 2] as number;
    const a = data[i + 3] as number;
    if (channel === 'velocity-r32u') {
      out[i] = Math.abs(r);
      out[i + 1] = Math.abs(g);
      out[i + 2] = Math.hypot(r, g);
      out[i + 3] = 1;
    } else {
      const scalar =
        channel === 'r'
          ? r
          : channel === 'g'
            ? g
            : channel === 'b'
              ? b
              : channel === 'a'
                ? a
                : 0.2126 * r + 0.7152 * g + 0.0722 * b;
      out[i] = scalar;
      out[i + 1] = scalar;
      out[i + 2] = scalar;
      out[i + 3] = 1;
    }
  }
  return { width: image.width, height: image.height, data: out };
}

function paintNonFiniteMagenta(source: FloatImage, rgba: Uint8ClampedArray): void {
  const { data } = source;
  for (let i = 0; i < data.length; i += 4) {
    if (
      !Number.isFinite(data[i] as number) ||
      !Number.isFinite(data[i + 1] as number) ||
      !Number.isFinite(data[i + 2] as number) ||
      !Number.isFinite(data[i + 3] as number)
    ) {
      rgba[i] = 255;
      rgba[i + 1] = 0;
      rgba[i + 2] = 255;
      rgba[i + 3] = 255;
    }
  }
}

function applyOptionalTile(
  image: FloatImage,
  viewState: TextureViewState,
): { readonly image: FloatImage; readonly tileError: string | null } {
  if (!viewState.tileEnabled) return { image, tileError: null };
  const extracted = extractTile(image, {
    tileWidth: viewState.tileWidth,
    tileHeight: viewState.tileHeight,
    index: viewState.tileIndex,
  });
  if (extracted.ok) return { image: extracted.value, tileError: null };
  const detail = extracted.error.detail as { readonly cause?: string };
  return { image, tileError: detail.cause ?? extracted.error.hint };
}

/**
 * Pure CPU display pipeline: decode raw readback bytes -> optional atlas tile crop ->
 * compute raw `imageStats` -> channel selection -> exposure/tonemap via `toRgba8` ->
 * optional NaN/Inf magenta highlight.
 */
export function projectTexturePreview(
  readback: DecodedTextureReadback,
  viewState: TextureViewState,
): ProjectedTexturePreview | null {
  const decoded = decodeReadbackFloatImage(readback, viewState.channel);
  if (decoded === null) {
    const fallback = decodeToRgba8(
      readback.bytes,
      readback.format,
      readback.width,
      readback.height,
      readback.aspect,
    );
    if (fallback === null) return null;
    return {
      width: readback.width,
      height: readback.height,
      rgba: fallback,
      sourceImage: null,
      stats: null,
      tileError: null,
    };
  }
  const { image: activeImage, tileError } = applyOptionalTile(decoded.image, viewState);
  const stats = imageStats(activeImage);
  const projected = projectChannelImage(activeImage, viewState.channel);
  const exposure = 2 ** viewState.exposureEv;
  const useByteRange =
    decoded.integerChannel && viewState.channel !== 'velocity-r32u' && viewState.tonemap !== 'auto';
  const range: [number, number] | 'auto' =
    viewState.tonemap === 'auto' ? 'auto' : useByteRange ? [0, 255] : [0, 1];
  const mapped = toRgba8(projected, {
    exposure,
    range,
    tonemap: viewState.tonemap === 'reinhard' ? 'reinhard' : 'clamp',
  });
  const rgba = new Uint8ClampedArray(new ArrayBuffer(mapped.byteLength));
  rgba.set(mapped);
  if (viewState.highlightNonFinite && stats.nonFinite > 0) {
    paintNonFiniteMagenta(projected, rgba);
  }
  return {
    width: activeImage.width,
    height: activeImage.height,
    rgba,
    sourceImage: activeImage,
    stats,
    tileError,
  };
}

export function formatStatValue(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1e5 || abs < 1e-3) return value.toExponential(2);
  if (abs >= 100) return value.toFixed(1);
  return value.toFixed(3);
}

export function summarizeImageStats(stats: ImageStats): FormattedImageStats {
  const min = Math.min(stats.min[0], stats.min[1], stats.min[2]);
  const max = Math.max(stats.max[0], stats.max[1], stats.max[2]);
  const mean = (stats.mean[0] + stats.mean[1] + stats.mean[2]) / 3;
  return {
    min: formatStatValue(min),
    mean: formatStatValue(mean),
    max: formatStatValue(max),
    nonFinite: stats.nonFinite,
  };
}
