import { LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL } from '@forgeax/engine-shader';
import { halfToFloat32, type KernelStandardLightInput } from '@forgeax/engine-shader/kernel-frame';
import {
  deriveTextureLayout,
  type IesProfileAsset,
  isCompressedFormat,
  mipDimension,
  numMipLevels,
  srgbChannelToLinear,
  type TextureAsset,
} from '@forgeax/engine-types';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelOwnedAssetApi,
  type KernelSceneLighting,
  type KernelStandardSceneRenderer,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '../core-index.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './contracts/gpu-texture-usage.js';
import { createLightResourceUnavailable } from './contracts/render-errors.js';

export const IES_SLICE_WIDTH = 256;
export const IES_SLICE_HEIGHT = 128;
export const IES_SLICE_CAPACITY = 32;
export const COOKIE_SLICE_SIZE = 256;
export const COOKIE_SLICE_CAPACITY = 32;
export const COOKIE_MIP_LEVEL_COUNT = numMipLevels({
  width: COOKIE_SLICE_SIZE,
  height: COOKIE_SLICE_SIZE,
});
export const COOKIE_SLICE_MIP_CHAIN_BYTES = (() => {
  let bytes = 0;
  for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
    const size = mipDimension(COOKIE_SLICE_SIZE, level);
    bytes += size * size * 4;
  }
  return bytes;
})();
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;

/**
 * The fixed GPU representation consumed by the extended-lighting Cookie
 * array. The matrix is deliberately keyed by Cookie slice rather than by
 * light: it carries only the source texture aspect correction. The shader
 * still owns the light-local basis, roll, and outer-cone projection, so one
 * Cookie can be shared by Spots with different directions or cone angles.
 */
/**
 * How a light-texture slice is filled. `mip-chain` is the CPU-prepared linear
 * RGBA8 chain (level 0 at 256x256 first, down to 1x1); `gpu-resample` names a
 * block-compressed source the renderer decodes and resamples on the GPU into
 * the same chain, since block formats have no CPU decoder.
 */
export type LightTextureSource =
  | { readonly kind: 'mip-chain'; readonly data: Uint8Array }
  | { readonly kind: 'gpu-resample'; readonly asset: TextureAsset };

interface CookieProjection {
  readonly source: LightTextureSource;
  readonly matrix: Float32Array;
  readonly aspect: number;
}

const COOKIE_PROJECTION_CACHE = new WeakMap<TextureAsset, CookieProjection | null>();

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * One source texel encoding: bytes per texel, the colour space its format
 * requires, and a reader that writes linear RGBA for texel `index`.
 */
interface SourceDecoder {
  readonly bytesPerTexel: number;
  readonly colorSpace: TextureAsset['colorSpace'];
  read(bytes: Uint8Array, view: DataView, index: number, out: Float32Array, at: number): void;
}

function unorm8Decoder(srgb: boolean, bgra: boolean): SourceDecoder {
  const toLinear = (value: number) => (srgb ? srgbChannelToLinear(value / 255) : value / 255);
  return {
    bytesPerTexel: 4,
    colorSpace: srgb ? 'srgb' : 'linear',
    read(bytes, _view, index, out, at) {
      const base = index * 4;
      out[at] = toLinear(bytes[base + (bgra ? 2 : 0)] ?? 0);
      out[at + 1] = toLinear(bytes[base + 1] ?? 0);
      out[at + 2] = toLinear(bytes[base + (bgra ? 0 : 2)] ?? 0);
      out[at + 3] = (bytes[base + 3] ?? 0) / 255;
    },
  };
}

function floatDecoder(bytesPerChannel: 2 | 4): SourceDecoder {
  return {
    bytesPerTexel: bytesPerChannel * 4,
    colorSpace: 'linear',
    read(_bytes, view, index, out, at) {
      for (let channel = 0; channel < 4; channel += 1) {
        const offset = (index * 4 + channel) * bytesPerChannel;
        const value =
          bytesPerChannel === 2
            ? halfToFloat32(view.getUint16(offset, true))
            : view.getFloat32(offset, true);
        // The slice is RGBA8: HDR sources keep their shape below 1 and clip
        // above it, so `intensity` stays the light's absolute scale.
        out[at + channel] = Number.isFinite(value) ? clamp01(value) : 0;
      }
    },
  };
}

const R8_DECODER: SourceDecoder = {
  bytesPerTexel: 1,
  colorSpace: 'linear',
  read(bytes, _view, index, out, at) {
    const value = (bytes[index] ?? 0) / 255;
    out[at] = value;
    out[at + 1] = value;
    out[at + 2] = value;
    out[at + 3] = 1;
  },
};

const SOURCE_DECODERS: Partial<Record<GPUTextureFormat, SourceDecoder>> = {
  rgba8unorm: unorm8Decoder(false, false),
  'rgba8unorm-srgb': unorm8Decoder(true, false),
  bgra8unorm: unorm8Decoder(false, true),
  'bgra8unorm-srgb': unorm8Decoder(true, true),
  r8unorm: R8_DECODER,
  rgba16float: floatDecoder(2),
  rgba32float: floatDecoder(4),
};

/** Corner-aligned linear interpolation on expansion, covered-texel mean on reduction. */
function resampleLine(
  source: Float32Array,
  target: Float32Array,
  length: number,
  start: number,
  step: number,
  targetStart: number,
): void {
  const scale = length / COOKIE_SLICE_SIZE;
  for (let i = 0; i < COOKIE_SLICE_SIZE; i++) {
    const out = targetStart + i * step;
    if (scale < 1) {
      const x = ((i + 0.5) / COOKIE_SLICE_SIZE) * (length - 1);
      const left = Math.floor(x);
      const a = start + left * step;
      const b = start + Math.min(left + 1, length - 1) * step;
      const t = x - left;
      for (let c = 0; c < 4; c++)
        target[out + c] = (source[a + c] as number) * (1 - t) + (source[b + c] as number) * t;
    } else {
      const begin = i * scale;
      const end = begin + scale;
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let x = Math.floor(begin); x < Math.ceil(end); x++) {
          const coverage = Math.min(end, x + 1) - Math.max(begin, x);
          sum += (source[start + x * step + c] as number) * coverage;
        }
        target[out + c] = sum / scale;
      }
    }
  }
}

/** Decode source rows straight into the horizontal filter, retaining only the f32 intermediates. */
function resampleCookie(asset: TextureAsset, decoder: SourceDecoder): Float32Array {
  const { width, height } = asset.shape.extent;
  const stride = COOKIE_SLICE_SIZE * 4;
  const horizontal = new Float32Array(height * stride);
  const row = width === COOKIE_SLICE_SIZE ? horizontal : new Float32Array(width * 4);
  const view = new DataView(asset.data.buffer, asset.data.byteOffset, asset.data.byteLength);
  for (let y = 0; y < height; y++) {
    const offset = row === horizontal ? y * stride : 0;
    for (let x = 0; x < width; x++)
      decoder.read(asset.data, view, y * width + x, row, offset + x * 4);
    if (row !== horizontal) resampleLine(row, horizontal, width, 0, 4, y * stride);
  }
  if (height === COOKIE_SLICE_SIZE) return horizontal;
  const level = new Float32Array(COOKIE_SLICE_SIZE * stride);
  for (let column = 0; column < stride; column += 4)
    resampleLine(horizontal, level, height, column, stride, column);
  return level;
}

function buildMipChain(level: Float32Array): Uint8Array {
  const data = new Uint8Array(COOKIE_SLICE_MIP_CHAIN_BYTES);
  let offset = 0;
  for (let size = COOKIE_SLICE_SIZE; size > 0; size >>= 1) {
    const row = size * 4;
    for (let i = 0; i < size * row; i++)
      data[offset++] = Math.round(clamp01(level[i] as number) * 255);
    // A reduced texel overwrites only values already consumed in this level.
    let destination = 0;
    for (let y = 0; y + 1 < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const top = y * row + x * 4;
        for (let c = 0; c < 4; c++) {
          const i = top + c;
          level[destination++] =
            ((level[i] as number) +
              (level[i + 4] as number) +
              (level[i + row] as number) +
              (level[i + row + 4] as number)) *
            0.25;
        }
      }
    }
  }
  return data;
}

/**
 * Project a 2D Cookie or RectAreaLight source texture into the renderer's
 * fixed linear 256x256 mipmapped array slice. Uncompressed RGBA8 and BGRA8 in
 * either colour space, R8 grayscale, RGBA16F and RGBA32F (clipped to [0, 1])
 * are decoded here, any size, with only level 0 of a packed chain read. GPU
 * block formats (BC/ETC2/ASTC) are handed to the renderer's GPU resample,
 * which applies the same filter. This is a producer-boundary operation cached
 * by the immutable TextureAsset object, so the frame path never decodes or
 * resamples the source repeatedly.
 */
export function prepareCookieProjection(asset: TextureAsset): CookieProjection | undefined {
  if (COOKIE_PROJECTION_CACHE.has(asset)) {
    return COOKIE_PROJECTION_CACHE.get(asset) ?? undefined;
  }
  const decoder = SOURCE_DECODERS[asset.format];
  const { width, height } = asset.shape.extent;
  const valid =
    decoder !== undefined &&
    asset.shape.viewDimension === '2d' &&
    asset.colorSpace === decoder.colorSpace &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    asset.data.byteLength >= width * height * decoder.bytesPerTexel;
  const compressed =
    decoder === undefined &&
    isCompressedFormat(asset.format) &&
    asset.shape.viewDimension === '2d' &&
    asset.mips.kind !== 'generate' &&
    asset.colorSpace === (asset.format.endsWith('-srgb') ? 'srgb' : 'linear') &&
    deriveTextureLayout({
      shape: asset.shape,
      format: asset.format,
      mips: asset.mips,
      actualByteLength: asset.data.byteLength,
    }).ok;
  if (!valid && !compressed) {
    COOKIE_PROJECTION_CACHE.set(asset, null);
    return undefined;
  }

  // Linear box-filtered mips are averaged from the float level 0 so each
  // level stays the true footprint mean; alpha is preserved for Cookie
  // semantics and ignored by RectAreaLight source textures.
  const source: LightTextureSource =
    decoder === undefined
      ? { kind: 'gpu-resample', asset }
      : {
          kind: 'mip-chain',
          data: buildMipChain(resampleCookie(asset, decoder)),
        };

  // Column-major mat4. The shader multiplies the unprojected local
  // (x/depth, y/depth) pair by this aspect-only matrix, then applies the
  // Spot's outer-cone tangent and the [0,1] translation. Keeping outerCone
  // out of this slice-keyed matrix allows one Cookie to be shared by lights.
  const matrix = new Float32Array(16);
  matrix[0] = asset.shape.extent.height / asset.shape.extent.width;
  matrix[5] = 1;
  matrix[10] = 1;
  matrix[15] = 1;
  const projection = {
    source,
    matrix,
    aspect: asset.shape.extent.width / asset.shape.extent.height,
  };
  COOKIE_PROJECTION_CACHE.set(asset, projection);
  return projection;
}

const FEATURE = 'light-cookie-resample';

interface ResampleJob {
  readonly source: TextureId;
  readonly asset: TextureAsset;
  readonly slice: number;
}

/**
 * Reconstructs the published linear cookie chain from a compressed texture, as passes of the
 * frame that first needs it. Each level writes a float texture for the next reduction and the
 * normalised level of the cookie slice.
 */
export class KernelIdLightCookieResampler {
  private program: ShaderProgramId | undefined;
  private readonly jobs: ResampleJob[] = [];
  private changed = false;
  private installed = false;

  constructor(
    private readonly assets: KernelOwnedAssetApi,
    private readonly renderer: KernelStandardSceneRenderer,
  ) {}

  /** Schedules `asset` into `slice` of the cookie array for the next frame. */
  queue(source: TextureId, asset: TextureAsset, slice: number): boolean {
    if (this.program === undefined) {
      const program = this.assets.registerShaderProgram({
        label: 'light-texture-resample',
        code: LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL,
        vertexEntryPoint: 'light_texture_fullscreen',
        fragmentEntryPoint: 'light_texture_resample_fragment',
        layoutFamilyId: 0,
        // Level 0 reads only the source and the others only the previous level.
        bindGroupLayouts: [
          [
            { binding: 0, buffer: { type: 'uniform' } },
            { binding: 1, texture: { sampleType: 'unfilterable-float' } },
            { binding: 2, texture: { sampleType: 'unfilterable-float' } },
          ],
        ],
        colorFormats: ['rgba32float', 'rgba8unorm'],
        cullMode: 'none',
      });
      if (!program.ok) return false;
      this.program = program.value;
    }
    const pending = this.jobs.findIndex((job) => job.slice === slice);
    if (pending >= 0) this.jobs.splice(pending, 1);
    this.jobs.push({ source, asset, slice });
    this.changed = true;
    return true;
  }

  /** Installs the passes of the queued jobs; `cookies` is the array they write. */
  prepareFrame(cookies: TextureId): void {
    if (!this.changed) return;
    this.remove();
    const program = this.program;
    if (program === undefined) return;
    const jobs = this.jobs.slice();
    const result = this.renderer.registerFeature({
      name: FEATURE,
      stage: 'before-scene',
      install: (builder): Result<void, KernelError> => {
        const target = builder.importTexture(
          `${FEATURE}/cookies`,
          {
            format: 'rgba8unorm',
            width: COOKIE_SLICE_SIZE,
            height: COOKIE_SLICE_SIZE,
            mipLevelCount: COOKIE_MIP_LEVEL_COUNT,
          },
          () => cookies,
        );
        if (!target.ok) return target;
        // One float texture per level: a pass may not sample the texture it renders to.
        const levels: KernelGraphTextureHandle[] = [];
        for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++) {
          const size = mipDimension(COOKIE_SLICE_SIZE, level);
          const floating = builder.createTexture(`${FEATURE}/level-${level}`, {
            format: 'rgba32float',
            width: size,
            height: size,
          });
          if (!floating.ok) return floating;
          levels.push(floating.value);
        }
        for (const [index, job] of jobs.entries()) {
          const { width, height } = job.asset.shape.extent;
          const source = builder.importTexture(
            `${FEATURE}/source-${index}`,
            { format: job.asset.format as GPUTextureFormat, width, height },
            () => job.source,
          );
          if (!source.ok) return source;
          for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++) {
            const floating = levels[level];
            const previous = level === 0 ? source.value : levels[level - 1];
            if (floating === undefined || previous === undefined) continue;
            const params = new Uint32Array(8);
            params[0] = width;
            params[1] = height;
            params[2] =
              job.asset.format.startsWith('bc4-') || job.asset.format.startsWith('eac-r11') ? 1 : 0;
            params[3] = level;
            params[6] = mipDimension(COOKIE_SLICE_SIZE, level);
            let bindings: BindingSetId | 0 = 0;
            const added = builder.addRasterPass(`${FEATURE}/slice-${job.slice}/mip-${level}`, {
              colorAttachments: [
                { target: floating, loadOp: 'clear', storeOp: 'store' },
                {
                  target: target.value,
                  mipLevel: level,
                  arrayLayer: job.slice,
                  loadOp: 'clear',
                  storeOp: 'store',
                },
              ],
              reads: [source.value, previous],
              prepare: (_frame, resources) => {
                const uniform = resources.writeUniform(params);
                const set = resources.beginBindingSet();
                set.bindUniformSlice(0, uniform.offset, uniform.length);
                resources.bindTexture(set, 1, source.value);
                resources.bindTexture(set, 2, previous);
                bindings = set.finish();
              },
              encode: (pass) => pass.drawFullscreen(program, bindings),
            });
            if (!added.ok) return added;
          }
        }
        return ok(undefined);
      },
    });
    this.installed = result.ok;
    this.changed = !result.ok;
  }

  /** The frame carrying the queued passes was submitted. */
  submitted(): void {
    if (!this.installed) return;
    this.jobs.length = 0;
    this.remove();
  }

  private remove(): void {
    if (!this.installed) return;
    this.renderer.unregisterFeature(FEATURE);
    this.installed = false;
  }

  dispose(): void {
    this.remove();
    if (this.program !== undefined) this.assets.destroyShaderProgram(this.program);
    this.program = undefined;
    this.jobs.length = 0;
  }
}

const MODIFIER_STRIDE_WORDS = 16;
const MODIFIER_INITIAL_ROWS = 64;
const DEFAULT_AXIS_X = [1, 0, 0] as const;
const DEFAULT_AXIS_Y = [0, 1, 0] as const;

export interface KernelLightModifierCandidate {
  readonly lightId: number;
  readonly entity: number;
  readonly iesHandle: number | undefined;
  readonly textureHandle: number | undefined;
  readonly axisX?: ArrayLike<number> | undefined;
  readonly axisY?: ArrayLike<number> | undefined;
  readonly rollDeg?: number | undefined;
  readonly halfWidth?: number | undefined;
  readonly halfHeight?: number | undefined;
  readonly rectRange?: number | undefined;
}

export interface LightModifierAssetReader {
  resolveAsset<T>(
    handle: number,
  ): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };
}
type AssetRecords = LightModifierAssetReader;

/** Device texture arrays shared by lights that refer to the same authored modifier. */
/**
 * GPU storage behind the modifier rows: two layered textures, one row buffer and one sampler.
 * Slices are uploaded as their source assets change; `publish` binds the rows for the frame.
 */
export interface LightModifierGpu {
  /** Completes work the uploads below depend on. */
  flush(): void;
  uploadIes(slice: number, data: Uint8Array): boolean;
  uploadCookieMipChain(slice: number, data: Uint8Array): boolean;
  /** Resamples a texture asset that has no cooked cookie mip chain into `slice`. */
  resampleCookie(source: () => TextureId | undefined, asset: TextureAsset, slice: number): boolean;
  /** The frame prepared last was submitted. */
  submitted(): void;
  /** Binds `rows` with the uploaded arrays, or the identity modifiers for `undefined`. */
  publish(rows: Uint8Array | undefined): void;
  /** Live GPU objects this storage holds. */
  readonly resourceCount: number;
  /** Releases the storage; a later upload creates it again. */
  dispose(): void;
}

/** Modifier storage as kernel resources, for an executor that binds them by id. */
class KernelLightModifierGpu implements LightModifierGpu {
  private ies: TextureId | undefined;
  private cookies: TextureId | undefined;
  private info: BufferId | undefined;
  private sampler: SamplerId | undefined;
  private readonly resampler: KernelIdLightCookieResampler;

  constructor(
    private readonly assets: KernelOwnedAssetApi,
    private readonly lighting: KernelSceneLighting,
    renderer: KernelStandardSceneRenderer,
    private rowBytes: number,
  ) {
    this.resampler = new KernelIdLightCookieResampler(assets, renderer);
  }

  flush(): void {}

  private array(
    label: string,
    format: typeof TEXTURE_FORMAT_R16_FLOAT | typeof TEXTURE_FORMAT_RGBA8_UNORM,
    width: number,
    height: number,
    arrayLayerCount: number,
    mipLevelCount: number,
    usage = GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
  ): TextureId | undefined {
    const texture = this.assets.createTexture({
      label,
      width,
      height,
      format,
      arrayLayerCount,
      mipLevelCount,
      usage,
    });
    return texture.ok ? texture.value : undefined;
  }

  uploadIes(slice: number, data: Uint8Array): boolean {
    this.ies ??= this.array(
      'light-modifier-ies',
      TEXTURE_FORMAT_R16_FLOAT,
      IES_SLICE_WIDTH,
      IES_SLICE_HEIGHT,
      IES_SLICE_CAPACITY,
      1,
    );
    return this.ies !== undefined && this.lighting.writeTextureLayer(this.ies, 0, slice, data).ok;
  }

  private cookieArray(): TextureId | undefined {
    // Resampled slices are rendered; cooked chains are copied.
    this.cookies ??= this.array(
      'light-modifier-cookies',
      TEXTURE_FORMAT_RGBA8_UNORM,
      COOKIE_SLICE_SIZE,
      COOKIE_SLICE_SIZE,
      COOKIE_SLICE_CAPACITY,
      COOKIE_MIP_LEVEL_COUNT,
      GPU_TEXTURE_USAGE_COPY_DST |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
    );
    return this.cookies;
  }

  uploadCookieMipChain(slice: number, data: Uint8Array): boolean {
    if (this.cookieArray() === undefined || this.cookies === undefined) return false;
    let offset = 0;
    for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
      const size = mipDimension(COOKIE_SLICE_SIZE, level);
      const bytes = size * size * 4;
      const texels = data.subarray(offset, offset + bytes);
      if (!this.lighting.writeTextureLayer(this.cookies, level, slice, texels).ok) return false;
      offset += bytes;
    }
    return true;
  }

  resampleCookie(source: () => TextureId | undefined, asset: TextureAsset, slice: number): boolean {
    const id = source();
    return (
      id !== undefined && this.cookieArray() !== undefined && this.resampler.queue(id, asset, slice)
    );
  }

  submitted(): void {
    this.resampler.submitted();
  }

  publish(rows: Uint8Array | undefined): void {
    if (this.cookies !== undefined) this.resampler.prepareFrame(this.cookies);
    if (rows !== undefined) this.reserveRows(rows.byteLength);
    if (rows === undefined || !this.ensureBuffers()) {
      this.lighting.setLightModifiers(undefined);
      return;
    }
    if (this.info === undefined || this.sampler === undefined) return;
    this.lighting.setLightModifiers(
      this.assets.writeBuffer(this.info, 0, rows).ok
        ? { ies: this.ies, cookie: this.cookies, sampler: this.sampler, info: this.info }
        : undefined,
    );
  }

  /** Replaces the row buffer when the light table outgrows it. */
  private reserveRows(bytes: number): void {
    if (bytes <= this.rowBytes) return;
    while (this.rowBytes < bytes) this.rowBytes *= 2;
    if (this.info === undefined) return;
    this.lighting.setLightModifiers(undefined);
    this.assets.destroyBuffer(this.info);
    this.info = undefined;
  }

  private ensureBuffers(): boolean {
    if (this.info === undefined) {
      const buffer = this.assets.createBuffer({
        label: 'light-modifier-info',
        size: this.rowBytes,
        usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_STORAGE,
      });
      if (!buffer.ok) return false;
      this.info = buffer.value;
    }
    if (this.sampler === undefined) {
      const sampler = this.assets.createSampler({
        addressModeU: 'repeat',
        addressModeV: 'clamp-to-edge',
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
      });
      if (!sampler.ok) return false;
      this.sampler = sampler.value;
    }
    return true;
  }

  get resourceCount(): number {
    return (
      (this.ies !== undefined ? 1 : 0) +
      (this.cookies !== undefined ? 1 : 0) +
      (this.info !== undefined ? 1 : 0) +
      (this.sampler !== undefined ? 1 : 0)
    );
  }

  dispose(): void {
    this.resampler.dispose();
    this.lighting.setLightModifiers(undefined);
    if (this.ies !== undefined) this.assets.destroyTexture(this.ies);
    if (this.cookies !== undefined) this.assets.destroyTexture(this.cookies);
    if (this.info !== undefined) this.assets.destroyBuffer(this.info);
    if (this.sampler !== undefined) this.assets.destroySampler(this.sampler);
    this.ies = undefined;
    this.cookies = undefined;
    this.info = undefined;
    this.sampler = undefined;
  }
}

export class KernelLightModifiers {
  /** One row per light plus the leading identity row; grows by doubling with the light table. */
  private payload = new Float32Array(MODIFIER_INITIAL_ROWS * MODIFIER_STRIDE_WORDS);
  private words = new Uint32Array(this.payload.buffer);
  private readonly byLight = new Map<number, KernelLightModifierCandidate>();
  private readonly iesSlices = new Map<number, number>();
  private readonly cookieSlices = new Map<number, number>();
  private readonly uploadedProfiles: (IesProfileAsset | undefined)[] = [];
  private readonly uploadedCookies: (TextureAsset | undefined)[] = [];
  private readonly invalidProfiles = new Set<number>();
  private rowBytes = new Uint8Array(this.payload.buffer);
  private readonly gpu: LightModifierGpu;

  constructor(source: {
    readonly assets: KernelOwnedAssetApi;
    readonly lighting: KernelSceneLighting;
    readonly renderer: KernelStandardSceneRenderer;
  }) {
    this.gpu = new KernelLightModifierGpu(
      source.assets,
      source.lighting,
      source.renderer,
      this.payload.byteLength,
    );
  }

  prepare(
    records: LightModifierAssetReader | undefined,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly KernelLightModifierCandidate[] | undefined,
    resolveTexture: (handle: number) => TextureId | undefined,
    onError?: (error: unknown) => void,
  ): void {
    if (records === undefined || candidates === undefined) {
      this.gpu.publish(undefined);
      return;
    }
    this.gpu.flush();
    const count = lights.length;
    const end = (count + 1) * MODIFIER_STRIDE_WORDS;
    if (end > this.payload.length) {
      let rows = this.payload.length / MODIFIER_STRIDE_WORDS;
      while (rows < count + 1) rows *= 2;
      this.payload = new Float32Array(rows * MODIFIER_STRIDE_WORDS);
      this.words = new Uint32Array(this.payload.buffer);
      this.rowBytes = new Uint8Array(this.payload.buffer);
    }
    this.payload.fill(0, 0, end);
    this.byLight.clear();
    this.iesSlices.clear();
    this.cookieSlices.clear();
    for (const candidate of candidates) this.byLight.set(candidate.lightId, candidate);
    let hasSources = false;
    for (let i = 0; i < count; i++) {
      const light = lights[i];
      const modifier = light === undefined ? undefined : this.byLight.get(light.id);
      if (modifier === undefined) continue;
      const iesSlice = this.iesSlice(onError, records, modifier);
      const cookie = this.cookieSlice(records, modifier.textureHandle, resolveTexture);
      const range = modifier.rectRange ?? 0;
      if (iesSlice === undefined && cookie === undefined && range <= 0) continue;
      hasSources = true;
      this.writeModifier(i + 1, modifier, range, iesSlice, cookie);
    }
    this.gpu.publish(hasSources ? this.rowBytes.subarray(0, end * 4) : undefined);
  }

  private writeModifier(
    index: number,
    modifier: KernelLightModifierCandidate,
    range: number,
    iesSlice: number | undefined,
    cookie: { readonly slice: number; readonly aspectCorrection: number } | undefined,
  ): void {
    const start = index * MODIFIER_STRIDE_WORDS;
    const x = modifier.axisX ?? DEFAULT_AXIS_X;
    const y = modifier.axisY ?? DEFAULT_AXIS_Y;
    this.payload[start] = x[0] ?? 1;
    this.payload[start + 1] = x[1] ?? 0;
    this.payload[start + 2] = x[2] ?? 0;
    this.payload[start + 3] = modifier.halfWidth ?? 0;
    this.payload[start + 4] = y[0] ?? 0;
    this.payload[start + 5] = y[1] ?? 1;
    this.payload[start + 6] = y[2] ?? 0;
    this.payload[start + 7] = modifier.halfHeight ?? 0;
    this.payload[start + 8] = modifier.rollDeg ?? 0;
    this.payload[start + 9] = cookie?.aspectCorrection ?? 1;
    this.payload[start + 10] = range > 0 ? 1 / (range * range) : 0;
    this.words[start + 12] = iesSlice === undefined ? 0 : iesSlice + 1;
    this.words[start + 13] = cookie === undefined ? 0 : cookie.slice + 1;
  }

  private iesSlice(
    onError: ((error: unknown) => void) | undefined,
    records: AssetRecords,
    modifier: KernelLightModifierCandidate,
  ): number | undefined {
    const handle = modifier.iesHandle;
    if (handle === undefined || !Number.isFinite(handle) || handle <= 0) return undefined;
    const known = this.iesSlices.get(handle);
    if (known !== undefined) return known;
    const slice = this.iesSlices.size;
    if (slice >= IES_SLICE_CAPACITY) return undefined;
    const asset = records.resolveAsset<IesProfileAsset>(handle);
    if (
      !asset.ok ||
      asset.value.kind !== 'ies-profile' ||
      asset.value.data.byteLength !== IES_SLICE_WIDTH * IES_SLICE_HEIGHT * 2
    ) {
      if (!this.invalidProfiles.has(handle)) {
        this.invalidProfiles.add(handle);
        onError?.(
          asset.ok
            ? createLightResourceUnavailable({
                entity: modifier.entity,
                feature: 'ies',
                generation: 0,
                sourceKey: String(handle),
                reason: 'format',
                expected: 'a cooked 256 × 128 r16float IesProfileAsset',
                actual: 'invalid profile payload',
                hint: 'recook the IES profile; the unresolved modifier is identity',
              })
            : asset.error,
        );
      }
      return undefined;
    }
    const profile = asset.value;
    this.invalidProfiles.delete(handle);
    if (this.uploadedProfiles[slice] !== profile) {
      if (!this.gpu.uploadIes(slice, profile.data)) return undefined;
      this.uploadedProfiles[slice] = profile;
    }
    this.iesSlices.set(handle, slice);
    return slice;
  }

  private cookieSlice(
    records: AssetRecords,
    handle: number | undefined,
    resolveTexture: (handle: number) => TextureId | undefined,
  ): { readonly slice: number; readonly aspectCorrection: number } | undefined {
    if (handle === undefined || !Number.isFinite(handle) || handle <= 0) return undefined;
    const known = this.cookieSlices.get(handle);
    const slice = known ?? this.cookieSlices.size;
    if (slice >= COOKIE_SLICE_CAPACITY) return undefined;
    const resolved = records.resolveAsset<TextureAsset>(handle);
    if (!resolved.ok || resolved.value.kind !== 'texture') return undefined;
    const asset = resolved.value;
    const projection = prepareCookieProjection(asset);
    if (projection === undefined) return undefined;
    if (this.uploadedCookies[slice] !== asset) {
      const uploaded =
        projection.source.kind === 'mip-chain'
          ? this.gpu.uploadCookieMipChain(slice, projection.source.data)
          : this.gpu.resampleCookie(() => resolveTexture(handle), asset, slice);
      if (!uploaded) return undefined;
      this.uploadedCookies[slice] = asset;
    }
    this.cookieSlices.set(handle, slice);
    return { slice, aspectCorrection: projection.matrix[0] ?? 1 };
  }

  /** The frame prepared last was submitted. */
  submitted(): void {
    this.gpu.submitted();
  }

  get resourceCount(): number {
    return this.gpu.resourceCount;
  }

  dispose(): void {
    this.gpu.dispose();
    this.uploadedProfiles.length = 0;
    this.uploadedCookies.length = 0;
  }
}
