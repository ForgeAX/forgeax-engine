import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { routeWorldError } from '@forgeax/engine-ecs/projection';
import type {
  KernelSceneLightFunctions,
  KernelStandardLightInput,
} from '@forgeax/engine-render-kernel';
import type { Buffer, RhiDevice, Sampler, Texture, TextureView } from '@forgeax/engine-rhi';
import type { IesProfileAsset, TextureAsset } from '@forgeax/engine-types';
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
  writeCookieSliceMipChain,
} from '../prepare/extended-lighting/resources';
import { prepareCookieProjection } from '../prepare/extended-lighting/spot-modifiers';
import { KernelLightCookieResampler } from './light-cookie-resample';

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

interface LightTextureArray {
  readonly texture: Texture;
  readonly view: TextureView;
}

type AssetRecords = ReturnType<typeof runtimeAssets>;

function createArray(
  device: RhiDevice,
  format: 'r16float' | 'rgba8unorm',
  width: number,
  height: number,
  layers: number,
  mipLevelCount: number,
): LightTextureArray | undefined {
  const texture = device.createTexture({
    label: format === 'r16float' ? 'light-ies-profiles' : 'light-cookie-textures',
    size: { width, height, depthOrArrayLayers: layers },
    format,
    textureBindingViewDimension: '2d-array',
    mipLevelCount,
    usage:
      GPU_TEXTURE_USAGE_COPY_DST |
      GPU_TEXTURE_USAGE_TEXTURE_BINDING |
      (format === 'rgba8unorm' ? GPU_TEXTURE_USAGE_RENDER_ATTACHMENT : 0),
  });
  if (!texture.ok) return undefined;
  const view = device.createTextureView(texture.value, { dimension: '2d-array' });
  if (!view.ok) {
    device.destroyTexture(texture.value);
    return undefined;
  }
  return { texture: texture.value, view: view.value };
}

/** Device texture arrays shared by lights that refer to the same authored modifier. */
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
  private ies: LightTextureArray | undefined;
  private cookies: LightTextureArray | undefined;
  private info: Buffer | undefined;
  private sampler: Sampler | undefined;
  private resampler: KernelLightCookieResampler | undefined;

  constructor(private readonly rhi: KernelSceneLightFunctions) {}

  prepare(
    world: World,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly KernelLightModifierCandidate[] | undefined,
    resolveTexture: (handle: number) => TextureView | undefined,
  ): void {
    if (world.assets === undefined || candidates === undefined) {
      this.rhi.setModifiers(undefined);
      return;
    }
    this.rhi.flush();
    const records = runtimeAssets(world.assets);
    const count = lights.length;
    const end = (count + 1) * MODIFIER_STRIDE_WORDS;
    if (end > this.payload.length) {
      let rows = this.payload.length / MODIFIER_STRIDE_WORDS;
      while (rows < count + 1) rows *= 2;
      this.payload = new Float32Array(rows * MODIFIER_STRIDE_WORDS);
      this.words = new Uint32Array(this.payload.buffer);
      if (this.info !== undefined) {
        this.rhi.setModifiers(undefined);
        this.rhi.device.destroyBuffer(this.info);
        this.info = undefined;
      }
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
    if (!hasSources || !this.ensureBuffers()) {
      this.rhi.setModifiers(undefined);
      return;
    }
    if (this.info === undefined || this.sampler === undefined) return;
    const bytes = this.payload.subarray(0, end);
    const write = this.rhi.device.queue.writeBuffer(this.info, 0, bytes);
    this.rhi.setModifiers(
      write.ok
        ? {
            iesView: this.ies?.view,
            cookieView: this.cookies?.view,
            sampler: this.sampler,
            infoBuffer: this.info,
            infoBufferByteSize: bytes.byteLength,
          }
        : undefined,
    );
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

  private ensureBuffers(): boolean {
    if (this.info === undefined) {
      const buffer = this.rhi.device.createBuffer({
        label: 'light-modifier-info',
        size: this.payload.byteLength,
        usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_STORAGE,
      });
      if (!buffer.ok) return false;
      this.info = buffer.value;
    }
    if (this.sampler === undefined) {
      const sampler = this.rhi.device.createSampler({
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
    const device = this.rhi.device;
    this.ies ??= createArray(
      device,
      'r16float',
      IES_SLICE_WIDTH,
      IES_SLICE_HEIGHT,
      IES_SLICE_CAPACITY,
      1,
    );
    if (this.ies === undefined) return undefined;
    if (this.uploadedProfiles[slice] !== profile) {
      const result = device.queue.writeTexture(
        { texture: this.ies.texture, origin: { x: 0, y: 0, z: slice } },
        profile.data,
        { offset: 0, bytesPerRow: IES_SLICE_WIDTH * 2, rowsPerImage: IES_SLICE_HEIGHT },
        { width: IES_SLICE_WIDTH, height: IES_SLICE_HEIGHT, depthOrArrayLayers: 1 },
      );
      if (!result.ok) return undefined;
      this.uploadedProfiles[slice] = profile;
    }
    this.iesSlices.set(handle, slice);
    return slice;
  }

  private cookieSlice(
    records: AssetRecords,
    handle: number | undefined,
    resolveTexture: (handle: number) => TextureView | undefined,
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
    const device = this.rhi.device;
    this.cookies ??= createArray(
      device,
      'rgba8unorm',
      COOKIE_SLICE_SIZE,
      COOKIE_SLICE_SIZE,
      COOKIE_SLICE_CAPACITY,
      COOKIE_MIP_LEVEL_COUNT,
    );
    if (this.cookies === undefined) return undefined;
    if (this.uploadedCookies[slice] !== asset) {
      if (projection.source.kind === 'mip-chain') {
        if (
          !writeCookieSliceMipChain(device, this.cookies.texture, slice, projection.source.data).ok
        )
          return undefined;
      } else {
        const source = resolveTexture(handle);
        if (source === undefined) return undefined;
        this.resampler ??= KernelLightCookieResampler.create(this.rhi);
        if (
          this.resampler === undefined ||
          !this.resampler.upload(source, asset, this.cookies.texture, slice)
        )
          return undefined;
      }
      this.uploadedCookies[slice] = asset;
    }
    this.cookieSlices.set(handle, slice);
    return { slice, aspectCorrection: projection.matrix[0] ?? 1 };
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
    this.rhi.setModifiers(undefined);
    const device = this.rhi.device;
    if (this.ies !== undefined) device.destroyTexture(this.ies.texture);
    if (this.cookies !== undefined) device.destroyTexture(this.cookies.texture);
    if (this.info !== undefined) device.destroyBuffer(this.info);
    this.resampler?.dispose();
    this.ies = undefined;
    this.cookies = undefined;
    this.info = undefined;
    this.sampler = undefined;
    this.resampler = undefined;
    this.uploadedProfiles.length = 0;
    this.uploadedCookies.length = 0;
  }
}
