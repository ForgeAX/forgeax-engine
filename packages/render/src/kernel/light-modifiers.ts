import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { routeWorldError } from '@forgeax/engine-ecs/projection';
import {
  type BufferId,
  type KernelOwnedAssetApi,
  type KernelSceneLighting,
  type KernelStandardLightInput,
  type KernelStandardSceneRenderer,
  type SamplerId,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { type IesProfileAsset, mipDimension, type TextureAsset } from '@forgeax/engine-types';
import { createLightResourceUnavailable } from '../errors/render';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_STORAGE } from '../gpu-usage';
import {
  COOKIE_MIP_LEVEL_COUNT,
  COOKIE_SLICE_CAPACITY,
  COOKIE_SLICE_SIZE,
  IES_SLICE_CAPACITY,
  IES_SLICE_HEIGHT,
  IES_SLICE_WIDTH,
} from '../prepare/extended-lighting/resources';
import { prepareCookieProjection } from '../prepare/extended-lighting/spot-modifiers';
import { KernelIdLightCookieResampler } from './light-cookie-resample-ids';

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

type AssetRecords = ReturnType<typeof runtimeAssets>;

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
    world: World,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly KernelLightModifierCandidate[] | undefined,
    resolveTexture: (handle: number) => TextureId | undefined,
  ): void {
    if (world.assets === undefined || candidates === undefined) {
      this.gpu.publish(undefined);
      return;
    }
    this.gpu.flush();
    const records = runtimeAssets(world.assets);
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
      const iesSlice = this.iesSlice(world, records, modifier);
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
    world: World,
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
        routeWorldError(
          world,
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
          { systemName: 'KernelRenderHost.ies-profile' },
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
