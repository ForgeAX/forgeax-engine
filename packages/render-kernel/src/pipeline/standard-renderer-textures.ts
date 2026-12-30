import {
  type KernelAssetApi,
  type KernelError,
  type KernelResourceKey,
  type KernelStandardRecoveryStore,
  type KernelStandardTextureInput,
  type KernelTextureRegionUpdateInput,
  kernelErr,
  ok,
  type Result,
  type resolveTextureUploadConfig,
  type TextureFormatCode,
  type TextureId,
  textureFormatBlockLayout,
  textureFormatCodeToGPUTextureFormat,
} from '@forgeax/engine-shader/kernel-frame';
import {
  type PendingMipGenItem,
  type PendingMipGenLayerRange,
  PendingMipGenQueue,
} from './alpha-coverage-mipgen.js';

export { type PendingMipGenItem, type PendingMipGenLayerRange, PendingMipGenQueue };

export interface KernelTextureUploadMeta {
  readonly width: number;
  readonly height: number;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
  readonly format: TextureFormatCode;
  readonly gpuFormat: GPUTextureFormat;
  readonly isCube: boolean;
  readonly is3d: boolean;
  readonly shouldGenerateMips: boolean;
  readonly alphaCoverageThreshold: number | undefined;
  readonly bytesPerRow: number;
  readonly rowsPerImage: number;
  readonly bytesPerBlock: number;
  readonly blockWidth: number;
  readonly blockHeight: number;
}

/**
 * Builds tracked upload metadata while preserving numeric `TextureFormatCode` storage
 * so in-place recovery patching and per-slice mipgen use exact block dimensions.
 */
export function buildKernelTextureUploadMeta(
  input: KernelStandardTextureInput,
  cfg: ReturnType<typeof resolveTextureUploadConfig>,
): KernelTextureUploadMeta {
  const gpuFormat = textureFormatCodeToGPUTextureFormat(cfg.format);
  const blk = textureFormatBlockLayout(gpuFormat);
  const bytesPerBlock = blk.bytesPerBlock;
  const blockWidth = blk.blockWidth;
  const blockHeight = blk.blockHeight;
  return {
    width: cfg.width,
    height: cfg.height,
    arrayLayerCount: cfg.arrayLayerCount,
    mipLevelCount: cfg.mipLevelCount,
    format: cfg.format,
    gpuFormat,
    isCube: input.textureBindingViewDimension === 'cube',
    is3d: input.dimension === '3d',
    shouldGenerateMips: cfg.shouldGenerateMips,
    alphaCoverageThreshold: input.alphaCoverageThreshold,
    bytesPerRow: Math.ceil(cfg.width / blockWidth) * bytesPerBlock,
    rowsPerImage: Math.ceil(cfg.height / blockHeight),
    bytesPerBlock,
    blockWidth,
    blockHeight,
  };
}

export function applyStandardTextureRegionUpdate(
  assets: KernelAssetApi,
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  textureUploadMeta: ReadonlyMap<KernelResourceKey, KernelTextureUploadMeta>,
  recovery: KernelStandardRecoveryStore,
  mipGenQueue: PendingMipGenQueue,
  vsm: { invalidateTexture(key: KernelResourceKey): void } | undefined,
  key: KernelResourceKey,
  region: KernelTextureRegionUpdateInput,
  canAlphaCoverageGpu = false,
): Result<boolean, KernelError> {
  const texId = textures.get(key);
  if (texId === undefined || assets.writeTextureRegion === undefined) return ok(false);
  const wr = assets.writeTextureRegion(
    texId,
    region.data,
    {
      offset: region.offset ?? 0,
      bytesPerRow: region.bytesPerRow,
      rowsPerImage: region.rowsPerImage,
    },
    { x: region.origin[0], y: region.origin[1], z: region.origin[2] },
    { width: region.size[0], height: region.size[1], depthOrArrayLayers: region.size[2] },
  );
  if (!wr.ok) return wr;
  const meta = textureUploadMeta.get(key);
  if (meta !== undefined) {
    recovery.patchTextureRegion(
      key,
      region,
      meta.bytesPerRow,
      meta.rowsPerImage,
      meta.bytesPerBlock,
      meta.blockWidth,
      meta.blockHeight,
    );
    if (meta.shouldGenerateMips) {
      const partialLayers =
        meta.arrayLayerCount > 1 && (region.origin[2] > 0 || region.size[2] < meta.arrayLayerCount);
      if (partialLayers) {
        mipGenQueue.enqueueUploadSlices(
          texId,
          meta,
          meta.alphaCoverageThreshold,
          meta.isCube,
          canAlphaCoverageGpu,
          region.origin[2],
          region.size[2],
        );
      } else {
        mipGenQueue.enqueueUpload(
          texId,
          meta,
          meta.alphaCoverageThreshold,
          meta.isCube,
          canAlphaCoverageGpu,
        );
      }
    }
  }
  vsm?.invalidateTexture(key);
  return ok(true);
}

export interface ExternalImageTextureMeta {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly mipLevelCount: number;
}

export interface ExternalImageTextureInput {
  readonly key: KernelResourceKey;
  readonly source: unknown;
  readonly width: number;
  readonly height: number;
  readonly format?: GPUTextureFormat | undefined;
  readonly mipLevels?: number | undefined;
  readonly flipY?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly label?: string | undefined;
}

export function uploadStandardExternalImageTexture(
  assets: KernelAssetApi,
  textures: Map<KernelResourceKey, TextureId>,
  textureUploadMeta: Map<KernelResourceKey, KernelTextureUploadMeta>,
  externalImageTexMeta: Map<KernelResourceKey, ExternalImageTextureMeta>,
  mipGenQueue: PendingMipGenQueue,
  vsm: { invalidateTexture(key: KernelResourceKey): void } | undefined,
  removeTexture: (key: KernelResourceKey) => boolean,
  input: ExternalImageTextureInput,
): Result<{ readonly textureId: TextureId; readonly recreated: boolean }, KernelError> {
  if (assets.uploadTextureExternalImage === undefined) {
    return kernelErr(
      'kernel-capability-unsupported',
      'KernelStandardSceneRenderer.ensureExternalImageTexture',
      'external image texture upload support',
      'backend does not implement uploadTextureExternalImage',
    );
  }
  const width = Math.max(1, input.width | 0);
  const height = Math.max(1, input.height | 0);
  const format: GPUTextureFormat = input.format ?? 'rgba8unorm-srgb';
  const maxMips = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const mipLevelCount =
    input.mipLevels !== undefined ? Math.max(1, Math.min(maxMips, input.mipLevels | 0)) : maxMips;
  const existing = textures.get(input.key);
  const prevMeta = externalImageTexMeta.get(input.key);
  if (
    existing !== undefined &&
    prevMeta !== undefined &&
    prevMeta.width === width &&
    prevMeta.height === height &&
    prevMeta.format === format &&
    prevMeta.mipLevelCount === mipLevelCount
  ) {
    const up = assets.uploadTextureExternalImage(existing, input.source, {
      width,
      height,
      flipY: input.flipY,
      premultipliedAlpha: input.premultipliedAlpha,
    });
    if (!up.ok) return up;
    if (mipLevelCount > 1) mipGenQueue.enqueueFull(existing);
    vsm?.invalidateTexture(input.key);
    return ok({ textureId: existing, recreated: false });
  }
  if (existing !== undefined) removeTexture(input.key);
  const formatCode = format === 'rgba8unorm' ? 1 : format === 'rgba16float' ? 3 : 2;
  const created = assets.createTexture({
    width,
    height,
    format: formatCode,
    mipLevelCount,
    arrayLayerCount: 1,
    usage: 0x04 | 0x02 | 0x01 | 0x10,
    label: input.label ?? 'dynamic-texture',
  });
  if (!created.ok) return created;
  const up = assets.uploadTextureExternalImage(created.value, input.source, {
    width,
    height,
    flipY: input.flipY,
    premultipliedAlpha: input.premultipliedAlpha,
  });
  if (!up.ok) {
    assets.destroyTexture(created.value);
    return up;
  }
  textures.set(input.key, created.value);
  textureUploadMeta.delete(input.key);
  externalImageTexMeta.set(input.key, { width, height, format, mipLevelCount });
  if (mipLevelCount > 1) mipGenQueue.enqueueFull(created.value);
  return ok({ textureId: created.value, recreated: true });
}
