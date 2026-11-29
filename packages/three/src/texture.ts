import {
  deriveTextureLayout,
  numMipLevels,
  ok,
  type ResolvedMaterialTextureCoordinates,
  type Result,
  type SamplerAsset,
  type TextureAsset,
  type TextureError,
  textureFormatBlock,
} from '@forgeax/engine-types';
import {
  ClampToEdgeWrapping,
  CompressedTexture,
  CubeTexture,
  Data3DTexture,
  DataArrayTexture,
  DataTexture,
  DepthTexture,
  EquirectangularReflectionMapping,
  FloatType,
  FramebufferTexture,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  LinearSRGBColorSpace,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  NoColorSpace,
  RedFormat,
  RepeatWrapping,
  RGBAFormat,
  RGFormat,
  SRGBColorSpace,
  type Texture,
  UnsignedByteType,
  UVMapping,
} from 'three/src/Three.Core.js';
import { compressedTextureFormat, projectCompressedTexture } from './compressed-texture';
import { invalid, unsupported } from './errors';

/** Project only matrices expressible by the existing native offset/rotation/scale contract. */
export function textureCoordinates(
  texture: Texture,
  updateMatrix = true,
): Result<ResolvedMaterialTextureCoordinates, Error> {
  if (updateMatrix && texture.matrixAutoUpdate) texture.updateMatrix();
  const [a, b, p, c, d, q, x, y, w] = texture.matrix.elements;
  if (!texture.matrix.elements.every((value) => Number.isFinite(Math.fround(value))))
    return invalid('Texture UV transform values', texture.uuid);
  if (p !== 0 || q !== 0 || w !== 1)
    return unsupported('Texture UV transform requires affine coordinates', texture.uuid);
  const scaleX = Math.hypot(a, b),
    columnY = Math.hypot(c, d);
  // Native R*S has orthogonal columns. Three S*R can introduce shear; never
  // approximate that matrix by dropping its shear or baking the shared image.
  if (
    scaleX !== 0 &&
    columnY !== 0 &&
    Math.abs((a / scaleX) * (c / columnY) + (b / scaleX) * (d / columnY)) > 1e-10
  )
    return unsupported(
      'Texture UV transform requires native affine support for shear',
      texture.uuid,
    );
  const rotation = (scaleX !== 0 ? Math.atan2(b, a) : Math.atan2(-c, d)) || 0;
  const scaleY = -Math.sin(rotation) * c + Math.cos(rotation) * d;
  if (![scaleX, scaleY].every((value) => Number.isFinite(Math.fround(value))))
    return invalid('Texture UV transform scale', texture.uuid);
  return ok({
    set: texture.channel,
    transform: texture.isRenderTargetTexture
      ? { offset: [x, 1 - y], scale: [scaleX, -scaleY], rotation: -rotation || 0 }
      : { offset: [x, y], scale: [scaleX, scaleY], rotation },
  });
}

export function textureValues(texture: Texture): unknown[] {
  // r187 Textures.updateTexture admits an image only when this version changes.
  // Image assignment and Source.dataReady alone never publish a GPU update.
  return [texture.version];
}

export function textureUploadPending(texture: Texture): boolean {
  const image = texture.image as { complete?: boolean } | null | undefined;
  return (
    texture.version === 0 || image == null || image.complete === false || !texture.source.dataReady
  );
}

/** Preserve Three's loading state through ordinary native asset publications. */
export function projectTextureUpload(
  texture: Texture,
  previous: TextureAsset | undefined,
  flipY = texture.flipY,
  usage: 'surface' | 'environment' = 'surface',
): Result<TextureAsset, Error | TextureError> {
  const valid = validateTexture(texture, usage);
  if (!valid.ok) return valid;
  if (!textureUploadPending(texture)) return projectTexture(texture, flipY, usage);
  if (previous !== undefined) return ok(previous);
  const image = texture.image as { width?: number; height?: number } | null | undefined;
  const allocate = texture.version > 0 && !texture.source.dataReady && image != null;
  const channels = texture.format === RGBAFormat ? 4 : texture.format === RGFormat ? 2 : 1;
  const format =
    texture instanceof CompressedTexture && Number(texture.format) !== RGBAFormat
      ? compressedTextureFormat(texture)
      : textureStorageFormat(texture, channels);
  const block = textureFormatBlock(format);
  const width = allocate ? (image.width ?? 0) : block.blockWidth;
  const height = allocate ? (image.height ?? 0) : block.blockHeight;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
    return invalid('Texture image extent', texture.uuid);
  const shape = uploadShape(texture, width, height);
  const mips = { kind: 'none' as const };
  const layout = deriveTextureLayout({ shape, format, mips });
  if (!layout.ok) return layout;
  // WebGPU initializes Three's default/allocation-only textures to zero.
  // Keep the format: a single-channel texture still samples alpha as one.
  return ok({
    kind: 'texture',
    shape,
    format,
    colorSpace: texture.colorSpace === SRGBColorSpace ? 'srgb' : 'linear',
    mips,
    data: new Uint8Array(layout.value.byteLength),
  });
}

export function samplerValues(texture: Texture): unknown[] {
  return [
    texture.magFilter,
    texture.minFilter,
    texture.wrapS,
    texture.wrapT,
    'wrapR' in texture ? texture.wrapR : undefined,
    texture.anisotropy,
    texture.generateMipmaps,
    texture.mipmaps.length,
  ];
}

/** GPU-owned and layered sources need their native lease route, never a loading placeholder. */
function unsupportedTextureSource(texture: Texture): boolean {
  return (
    texture.isRenderTargetTexture ||
    ('isStorageTexture' in texture && texture.isStorageTexture === true) ||
    texture instanceof FramebufferTexture ||
    texture instanceof CubeTexture ||
    texture instanceof DepthTexture
  );
}

/** A volume or layered data texture: a GLSL program's `sampler3D` or `sampler2DArray`. */
export function layeredTexture(texture: Texture): '3d' | '2d-array' | undefined {
  return texture instanceof Data3DTexture
    ? '3d'
    : texture instanceof DataArrayTexture
      ? '2d-array'
      : undefined;
}

function layeredShape(dimension: '3d' | '2d-array', width: number, height: number, depth: number) {
  return dimension === '3d'
    ? { viewDimension: dimension, extent: { width, height, depth } }
    : { viewDimension: dimension, extent: { width, height, layers: depth } };
}

/** The shape an upload allocates: one 2D level, or one layer of a layered texture. */
function uploadShape(texture: Texture, width: number, height: number) {
  const layered = layeredTexture(texture);
  return layered === undefined
    ? { viewDimension: '2d' as const, extent: { width, height } }
    : layeredShape(layered, width, height, 1);
}

/** Layers are stored one after another, each as WebGL uploads it: no row flip. */
function projectLayeredTexture(
  texture: Texture,
  dimension: '3d' | '2d-array',
): Result<TextureAsset, Error | TextureError> {
  const channels = texture.format === RGBAFormat ? 4 : texture.format === RGFormat ? 2 : 1;
  const format = textureStorageFormat(texture, channels);
  const image = texture.image as {
    data?: unknown;
    width?: number;
    height?: number;
    depth?: number;
  };
  const { width = 0, height = 0, depth = 0, data } = image;
  if (![width, height, depth].every((extent) => Number.isInteger(extent) && extent >= 1))
    return invalid('Texture image extent', texture.uuid);
  if (
    texture.type === FloatType
      ? !(data instanceof Float32Array)
      : texture.type === HalfFloatType
        ? !(data instanceof Uint16Array)
        : !(data instanceof Uint8Array || data instanceof Uint8ClampedArray)
  )
    return invalid('DataTexture storage', texture.uuid);
  const shape = layeredShape(dimension, width, height, depth);
  const mips = { kind: 'none' as const };
  const layout = deriveTextureLayout({ shape, format, mips });
  if (!layout.ok) return layout;
  const view = data as Uint8Array | Uint16Array | Float32Array;
  if (view.byteLength < layout.value.byteLength)
    return invalid('DataTexture byte length', texture.uuid);
  return ok({
    kind: 'texture',
    shape,
    format,
    colorSpace: texture.colorSpace === SRGBColorSpace ? 'srgb' : 'linear',
    mips,
    data: new Uint8Array(view.buffer, view.byteOffset, layout.value.byteLength).slice(),
  });
}

export function validateTexture(
  texture: Texture,
  usage: 'surface' | 'environment' = 'surface',
): Result<void, Error> {
  if (
    texture.mapping !== (usage === 'environment' ? EquirectangularReflectionMapping : UVMapping) ||
    (!(texture instanceof CompressedTexture) &&
      (![RedFormat, RGFormat, RGBAFormat].some((format) => texture.format === format) ||
        ![UnsignedByteType, HalfFloatType, FloatType].some((type) => texture.type === type)))
  )
    return unsupported('Texture mapping/format/type/premultiplyAlpha', texture.uuid);
  if (unsupportedTextureSource(texture))
    return unsupported('Texture shape/source kind', texture.uuid);
  if (!Number.isInteger(texture.channel) || texture.channel < 0 || texture.channel > 3)
    return unsupported('Texture.channel outside r187 UV0-UV3', texture.uuid);
  if (![1, 2, 4, 8].includes(texture.unpackAlignment))
    return invalid('Texture.unpackAlignment', texture.uuid);
  if (
    texture.type !== UnsignedByteType &&
    !(texture instanceof DataTexture) &&
    layeredTexture(texture) === undefined
  )
    return unsupported('Float image sources require DataTexture', texture.uuid);
  if (
    !(texture instanceof CompressedTexture) &&
    texture.colorSpace === SRGBColorSpace &&
    (texture.format !== RGBAFormat || texture.type !== UnsignedByteType)
  )
    return unsupported('sRGB requires RGBA unsigned-byte texture storage', texture.uuid);
  if (
    ![NoColorSpace, LinearSRGBColorSpace, SRGBColorSpace].some(
      (value) => value === texture.colorSpace,
    )
  )
    return unsupported('Texture.colorSpace', texture.uuid);
  return ok(undefined);
}

export function projectTexture(
  texture: Texture,
  flipY = texture.flipY,
  usage: 'surface' | 'environment' = 'surface',
): Result<TextureAsset, Error | TextureError> {
  const valid = validateTexture(texture, usage);
  if (!valid.ok) return valid;
  const layered = layeredTexture(texture);
  if (layered !== undefined) return projectLayeredTexture(texture, layered);
  if (texture instanceof CompressedTexture) return ok(projectCompressedTexture(texture));
  return projectImageTexture(texture, flipY);
}

/** A 2D image or data texture with its authored or generated mip chain. */
function projectImageTexture(
  texture: Texture,
  flipY: boolean,
): Result<TextureAsset, Error | TextureError> {
  const channels = texture.format === RGBAFormat ? 4 : texture.format === RGFormat ? 2 : 1;
  const srgb = texture.colorSpace === SRGBColorSpace;
  const format = textureStorageFormat(texture, channels);
  const images: readonly unknown[] = texture.mipmaps.length > 0 ? texture.mipmaps : [texture.image];
  const base = readImage(texture, images[0], channels, flipY);
  if (!base.ok) return base;
  const { width, height } = base.value;
  if (images.length > numMipLevels({ width, height }))
    return invalid('Texture mip count', texture.uuid);
  const shape = { viewDimension: '2d' as const, extent: { width, height } };
  const mips: TextureAsset['mips'] =
    texture.mipmaps.length > 0
      ? { kind: 'packed', levelCount: images.length }
      : { kind: texture.generateMipmaps ? 'generate' : 'none' };
  const layout = deriveTextureLayout({ shape, format, mips });
  if (!layout.ok) return layout;
  const data = images.length === 1 ? base.value.data : new Uint8Array(layout.value.byteLength);
  for (let level = 0; level < images.length; level++) {
    const image = level === 0 ? base : readImage(texture, images[level], channels, flipY);
    if (!image.ok) return image;
    const target = layout.value.levels[level];
    if (
      target === undefined ||
      image.value.width !== target.width ||
      image.value.height !== target.height
    )
      return invalid('Texture mip extent', texture.uuid);
    if (data !== image.value.data) data.set(image.value.data, target.byteOffset);
  }
  return ok({ kind: 'texture', shape, format, colorSpace: srgb ? 'srgb' : 'linear', mips, data });
}

function textureStorageFormat(texture: Texture, channels: number): GPUTextureFormat {
  return texture.type === FloatType
    ? channels === 4
      ? 'rgba32float'
      : channels === 2
        ? 'rg32float'
        : 'r32float'
    : texture.type === HalfFloatType
      ? channels === 4
        ? 'rgba16float'
        : channels === 2
          ? 'rg16float'
          : 'r16float'
      : channels === 4
        ? texture.colorSpace === SRGBColorSpace
          ? 'rgba8unorm-srgb'
          : 'rgba8unorm'
        : channels === 2
          ? 'rg8unorm'
          : 'r8unorm';
}

function readImage(
  texture: Texture,
  image: unknown,
  channels: number,
  flipY: boolean,
): Result<{ width: number; height: number; data: Uint8Array }, Error> {
  if (typeof image !== 'object' || image === null)
    return unsupported('Texture image not loaded; await TextureLoader.loadAsync()', texture.uuid);
  const dimensions = image as {
    width?: number;
    height?: number;
    videoWidth?: number;
    videoHeight?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    data?: unknown;
  };
  const width = dimensions.videoWidth ?? dimensions.naturalWidth ?? dimensions.width ?? 0;
  const height = dimensions.videoHeight ?? dimensions.naturalHeight ?? dimensions.height ?? 0;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
    return invalid('Texture image extent', texture.uuid);
  const bytesPerPixel =
    channels * (texture.type === HalfFloatType ? 2 : texture.type === FloatType ? 4 : 1);
  const row = width * bytesPerPixel;
  if (dimensions.data !== undefined) {
    const source = dimensions.data;
    if (
      texture.type === FloatType
        ? !(source instanceof Float32Array)
        : texture.type === HalfFloatType
          ? !(source instanceof Uint16Array)
          : !(source instanceof Uint8Array || source instanceof Uint8ClampedArray)
    )
      return invalid('DataTexture storage', texture.uuid);
    const view = source as Uint8Array | Uint8ClampedArray | Uint16Array | Float32Array;
    const stride = row;
    if (view.byteLength < stride * (height - 1) + row)
      return invalid('DataTexture byte length', texture.uuid);
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    return ok({ width, height, data: copyImageRows(bytes, row, height, flipY) });
  } else {
    if (typeof document === 'undefined')
      return unsupported('image texture requires a browser or RGBA DataTexture', texture.uuid);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
    if (context === null)
      return unsupported('CanvasRenderingContext2D for image decode', texture.uuid);
    try {
      context.drawImage(image as CanvasImageSource, 0, 0, width, height);
      const rgba = context.getImageData(0, 0, width, height).data;
      const premultiply = texture.premultiplyAlpha;
      if (channels === 4 && !premultiply) {
        // ImageData is a new, independent snapshot of the converted sRGB canvas.
        const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
        return ok({ width, height, data: flipY ? copyImageRows(bytes, row, height, true) : bytes });
      }
      const pixels = new Uint8Array(row * height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const target = ((flipY ? height - 1 - y : y) * width + x) * channels;
          for (let channel = 0; channel < channels; channel++)
            pixels[target + channel] = Math.round(
              (rgba[(y * width + x) * 4 + channel] ?? 0) *
                (premultiply && channel < 3 ? (rgba[(y * width + x) * 4 + 3] ?? 255) / 255 : 1),
            );
        }
      }
      return ok({ width, height, data: pixels });
    } catch {
      return unsupported(
        'Texture image read; check CORS and decoded image readiness',
        texture.uuid,
      );
    }
  }
}

function copyImageRows(bytes: Uint8Array, row: number, height: number, flipY: boolean): Uint8Array {
  if (!flipY) return bytes.slice(0, row * height);
  const pixels = new Uint8Array(row * height);
  for (let y = 0; y < height; y++)
    pixels.set(bytes.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  return pixels;
}

export function projectSampler(texture: Texture): Result<SamplerAsset, Error> {
  const address = (value: number): GPUAddressMode | undefined =>
    value === ClampToEdgeWrapping
      ? 'clamp-to-edge'
      : value === RepeatWrapping
        ? 'repeat'
        : value === MirroredRepeatWrapping
          ? 'mirror-repeat'
          : undefined;
  const min = texture.minFilter;
  if (
    ![
      NearestFilter,
      LinearFilter,
      NearestMipmapNearestFilter,
      NearestMipmapLinearFilter,
      LinearMipmapNearestFilter,
      LinearMipmapLinearFilter,
    ].includes(min)
  )
    return unsupported('Texture.minFilter', texture.uuid);
  const u = address(texture.wrapS),
    v = address(texture.wrapT),
    // A volume's third axis: r187 Data3DTexture.wrapR.
    w = texture instanceof Data3DTexture ? address(texture.wrapR) : 'clamp-to-edge';
  if (
    u === undefined ||
    v === undefined ||
    w === undefined ||
    ![NearestFilter, LinearFilter].includes(texture.magFilter)
  )
    return unsupported('Texture wrapping/magFilter', texture.uuid);
  if (!Number.isInteger(texture.anisotropy) || texture.anisotropy < 1)
    return invalid('Texture.anisotropy', texture.uuid);
  const filter = [NearestFilter, NearestMipmapNearestFilter, NearestMipmapLinearFilter].some(
    (value) => value === min,
  )
    ? ('nearest' as const)
    : ('linear' as const);
  // r187 WebGPU converts the minification constant once for both filter modes.
  const anisotropy =
    texture.magFilter === LinearFilter && filter === 'linear' ? texture.anisotropy : 1;
  if (anisotropy > 16) return invalid('Texture.anisotropy exceeds WebGPU maximum 16', texture.uuid);
  return ok({
    kind: 'sampler',
    addressModeU: u,
    addressModeV: v,
    ...(texture instanceof Data3DTexture ? { addressModeW: w } : {}),
    magFilter: texture.magFilter === NearestFilter ? 'nearest' : 'linear',
    minFilter: filter,
    mipmapFilter: filter,
    ...(anisotropy > 1 ? { maxAnisotropy: anisotropy } : {}),
  });
}
