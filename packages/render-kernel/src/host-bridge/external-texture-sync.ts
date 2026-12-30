// Synchronizes caller-imported ExternalTextureSource references (gpu-texture and live
// HTMLVideoElement / VideoFrame) and 3D Camera Color LUTs onto KernelSceneSource.

import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';
import type {
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardCameraInput,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
} from '@forgeax/engine-shader/kernel-frame';
import type { MaterialAsset, MaterialValue } from '@forgeax/engine-types';
import type {
  KernelAssetApi,
  KernelExternalImageSource,
  KernelOwnedAssetApi,
} from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import type { TextureId } from '../handles.js';
import { type ExternalTextureSource, isExternalTextureSource } from './scene-helpers.js';
import { kernelTextureFormatCode } from './viewport-output.js';

// Retained image sources invalidate consuming materials when their content
// changes. Stage new subscriptions until the full pass set has been accepted.
export interface MaterialImageDependencies {
  consumers?: Set<Set<number>>;
}

export function trackImageConsumer(
  keys: Set<number>,
  consumer: number | MaterialImageDependencies,
) {
  if (typeof consumer === 'number') keys.add(consumer);
  else {
    consumer.consumers ??= new Set();
    consumer.consumers.add(keys);
  }
}

export interface KernelExternalTextureResolvedImage {
  readonly kind: 'imageSource';
  readonly source: KernelExternalImageSource;
  readonly width: number;
  readonly height: number;
}

export interface KernelExternalTextureResolvedKernelTexture {
  readonly kind: 'kernelTexture';
  readonly textureId: TextureId;
  readonly version: number;
}

export interface KernelExternalTextureResolvedKernelExternal {
  readonly kind: 'kernelExternal';
  readonly externalId: number;
}

export type KernelExternalTextureResolved =
  | KernelExternalTextureResolvedKernelExternal
  | KernelExternalTextureResolvedImage
  | KernelExternalTextureResolvedKernelTexture;

const IMAGE_COPY_TEXTURE_USAGE = 0x04 | 0x02 | 0x10;

export interface KernelExternalTextureResolver {
  resolve(
    source: ExternalTextureSource,
    slotExternal: boolean,
  ): KernelExternalTextureResolved | undefined;
  beginFrame(): void;
  bindsKernelExternal?(source: ExternalTextureSource): boolean;
}

export interface ExternalTextureSyncHostAdapter {
  readonly assets: Partial<KernelAssetApi>;
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void;
  unregisterExternalTexture(key: KernelResourceKey): boolean;
}

export interface ExternalSlotShaderBinding {
  readonly customShaderKey: KernelResourceKey;
  readonly customBindings: readonly KernelStandardMaterialCustomBinding[];
}

const EXTERNAL_UNLIT_SHADER_KEY = 'ecs:external-texture:unlit';
const EXTERNAL_UNLIT_WGSL = RENDER_WGSL_ASSETS['ecs/external-texture/external-unlit'];

interface OrdinaryBinding {
  readonly key: string;
  readonly textureId: TextureId;
  readonly copy?: { readonly width: number; readonly height: number };
}

interface TrackedOrdinaryExternalTexture {
  readonly source: ExternalTextureSource;
  binding: OrdinaryBinding | undefined;
  materialKeys: Set<number>;
  generation: number;
  changed: boolean;
}

function externalSourceCacheKey(source: ExternalTextureSource): string {
  return `ext:${source.owner}:${source.id}`;
}

export function extractExternalTextureSource(
  val: MaterialValue | null | undefined,
): ExternalTextureSource | undefined {
  if (val === null || val === undefined || typeof val !== 'object') return undefined;
  if (isExternalTextureSource(val)) return val;
  if ('source' in val) {
    const nested = (val as { readonly source?: unknown }).source;
    if (isExternalTextureSource(nested)) return nested;
  }
  return undefined;
}

export function findExternalTextureParamSource(
  asset: MaterialAsset,
): ExternalTextureSource | undefined {
  const params = 'parameters' in asset ? asset.parameters : undefined;
  if (!params?.length || !asset.values) return undefined;
  for (const param of params) {
    if (param?.type !== 'texture_external') continue;
    const ext = extractExternalTextureSource(asset.values[param.name]);
    if (ext !== undefined) return ext;
  }
  return undefined;
}

export class EcsExternalTextureSync {
  private readonly source: KernelSceneSource;
  private host: ExternalTextureSyncHostAdapter | undefined;
  private resolver: KernelExternalTextureResolver | undefined;
  private externalShaderRegistered = false;
  private readonly kernelExternalSlots = new Map<
    string,
    { readonly source: ExternalTextureSource; bound: boolean }
  >();
  private readonly ordinaryEntries = new Map<string, TrackedOrdinaryExternalTexture>();

  constructor(
    source: KernelSceneSource,
    host?: ExternalTextureSyncHostAdapter,
    private readonly retireImage?: (users: Set<number>, release: () => void) => void,
  ) {
    this.source = source;
    this.host = host;
  }

  setHost(host: ExternalTextureSyncHostAdapter | undefined): void {
    this.host = host;
  }

  setResolver(resolver: KernelExternalTextureResolver | undefined): void {
    this.resolver = resolver;
  }

  private ensureExternalUnlitShader(): KernelResourceKey | undefined {
    if (this.externalShaderRegistered) return EXTERNAL_UNLIT_SHADER_KEY;
    const res = this.source.registerCustomShader(EXTERNAL_UNLIT_SHADER_KEY, EXTERNAL_UNLIT_WGSL, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      cullMode: 'none',
      customMaterialLayout: [
        { binding: 1, visibility: 'fragment', kind: 'texture-external' },
        { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
      ],
      label: 'ecs.external-texture.unlit',
    });
    if (!res.ok) return undefined;
    this.externalShaderRegistered = true;
    return EXTERNAL_UNLIT_SHADER_KEY;
  }

  private kernelBindsExternal(source: ExternalTextureSource): boolean {
    return (
      this.host?.assets.setExternalTexture !== undefined &&
      this.resolver?.bindsKernelExternal?.(source) === true
    );
  }

  externalSlotSamplesCopy(source: ExternalTextureSource): boolean {
    if (this.kernelBindsExternal(source)) return false;
    const assets = this.host?.assets;
    return (
      assets?.copyExternalImageToTexture !== undefined || assets?.importGpuTexture !== undefined
    );
  }

  ensureExternalSlotBinding(
    extSource: ExternalTextureSource,
  ): ExternalSlotShaderBinding | undefined | null {
    if (!this.kernelBindsExternal(extSource)) return undefined;
    const customShaderKey = this.ensureExternalUnlitShader();
    if (customShaderKey === undefined) return null;
    const key = externalSourceCacheKey(extSource);
    if (!this.kernelExternalSlots.has(key)) {
      this.kernelExternalSlots.set(key, { source: extSource, bound: false });
    }
    return {
      customShaderKey,
      customBindings: [{ binding: 1, kind: 'external-texture', externalId: extSource.id }],
    };
  }

  resolveExternalSlotOverride(
    asset: MaterialAsset,
    materialKey: number | MaterialImageDependencies,
  ): Partial<KernelStandardMaterialInput> | undefined | null {
    const extSource = findExternalTextureParamSource(asset);
    if (extSource === undefined) return undefined;
    if (this.externalSlotSamplesCopy(extSource)) {
      return {
        unlit: true,
        doubleSided: true,
        cullMode: 'none',
        fog: false,
        baseColorTextureKey: this.ensureOrdinaryTexture(extSource, materialKey),
      };
    }
    const binding = this.ensureExternalSlotBinding(extSource);
    if (binding === undefined || binding === null) return binding;
    return {
      unlit: true,
      doubleSided: true,
      cullMode: 'none',
      fog: false,
      customShaderKey: binding.customShaderKey,
      customBindings: binding.customBindings,
    };
  }

  private syncKernelExternalSlots(): void {
    const assets = this.host?.assets;
    if (this.kernelExternalSlots.size === 0 || assets?.setExternalTexture === undefined) return;
    for (const slot of this.kernelExternalSlots.values()) {
      const resolved = this.resolver?.resolve(slot.source, true);
      if (resolved?.kind === 'kernelExternal') {
        slot.bound = true;
      } else if (slot.bound) {
        assets.setExternalTexture(slot.source.id, undefined);
        slot.bound = false;
      }
    }
  }

  private releaseBinding(binding: OrdinaryBinding | undefined): void {
    if (!binding) return;
    this.host?.unregisterExternalTexture(binding.key);
    if (binding.copy) this.host?.assets.destroyTexture?.(binding.textureId);
  }

  private replaceBinding(
    entry: TrackedOrdinaryExternalTexture,
    textureId?: TextureId,
    image?: KernelExternalTextureResolvedImage,
  ): void {
    const previous = entry.binding;
    if (!previous && textureId === undefined) return;
    if (this.retireImage) {
      this.retireImage(entry.materialKeys, () => this.releaseBinding(previous));
      entry.materialKeys = new Set();
    } else {
      this.releaseBinding(previous);
      if (entry.materialKeys.size) entry.changed = true;
    }
    entry.binding = undefined;
    if (textureId === undefined) return;
    const base = externalSourceCacheKey(entry.source);
    entry.generation++;
    const key = this.retireImage && entry.generation > 1 ? `${base}:g${entry.generation}` : base;
    this.host?.registerExternalTexture(key, textureId);
    entry.binding = {
      key,
      textureId,
      ...(image ? { copy: { width: image.width, height: image.height } } : {}),
    };
  }

  private applyResolvedImage(
    entry: TrackedOrdinaryExternalTexture,
    resolved: KernelExternalTextureResolvedImage,
  ): void {
    const assets = this.host?.assets;
    if (!assets?.copyExternalImageToTexture) return;
    const { width, height, source } = resolved;
    const current = entry.binding;
    if (current?.copy?.width === width && current.copy.height === height) {
      assets.copyExternalImageToTexture(current.textureId, source, width, height);
      return;
    }
    const created = assets.createTexture?.({
      width,
      height,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: IMAGE_COPY_TEXTURE_USAGE,
      label: 'ecs.external-image-copy',
    });
    if (!created?.ok) return;
    if (!assets.copyExternalImageToTexture(created.value, source, width, height).ok) {
      assets.destroyTexture?.(created.value);
      return;
    }
    this.replaceBinding(entry, created.value, resolved);
  }

  private refreshBinding(entry: TrackedOrdinaryExternalTexture): void {
    const resolved = this.resolver?.resolve(entry.source, false);
    if (resolved?.kind === 'imageSource') this.applyResolvedImage(entry, resolved);
    else if (resolved?.kind !== 'kernelTexture') this.replaceBinding(entry);
    else if (entry.binding?.copy || entry.binding?.textureId !== resolved.textureId)
      this.replaceBinding(entry, resolved.textureId);
  }

  ensureOrdinaryTexture(
    extSource: ExternalTextureSource,
    materialKey: number | MaterialImageDependencies,
  ): KernelResourceKey | undefined {
    const key = externalSourceCacheKey(extSource);
    let entry = this.ordinaryEntries.get(key);
    if (!entry) {
      entry = {
        source: extSource,
        binding: undefined,
        materialKeys: new Set(),
        generation: 0,
        changed: false,
      };
      this.ordinaryEntries.set(key, entry);
    }
    this.refreshBinding(entry);
    trackImageConsumer(entry.materialKeys, materialKey);
    return entry.binding?.key;
  }

  syncOrdinaryTextures(invalidateMaterial?: (materialKey: number) => void): void {
    this.syncKernelExternalSlots();
    if (this.ordinaryEntries.size === 0 || !this.resolver) return;
    for (const entry of this.ordinaryEntries.values()) {
      this.refreshBinding(entry);
      if (!entry.changed || !invalidateMaterial) continue;
      entry.changed = false;
      for (const mk of entry.materialKeys) invalidateMaterial(mk);
    }
  }

  clear(): void {
    for (const entry of this.ordinaryEntries.values()) this.releaseBinding(entry.binding);
    this.ordinaryEntries.clear();
    for (const slot of this.kernelExternalSlots.values()) {
      if (slot.bound) this.host?.assets.setExternalTexture?.(slot.source.id, undefined);
    }
    this.kernelExternalSlots.clear();
    this.externalShaderRegistered = false;
  }
}

interface LutAssetShape {
  readonly kind?: string;
  readonly format?: GPUTextureFormat;
  readonly shape?: {
    readonly viewDimension?: string;
    readonly extent?: { readonly width: number; readonly height: number; readonly depth?: number };
  };
  readonly data?: Uint8Array;
}

function read3dLutAsset(
  worldAssets: unknown,
  handle: number,
): { data: Uint8Array; format: GPUTextureFormat; size: number } | undefined {
  if (!(handle > 0) || !worldAssets || typeof worldAssets !== 'object') return undefined;
  const reg = worldAssets as {
    readonly read?: (h: number) => { readonly ok: boolean; readonly value?: unknown };
    readonly snapshot?: (h: number) => { readonly ok: boolean; readonly value?: unknown };
  };
  const res = reg.read?.(handle) ?? reg.snapshot?.(handle);
  if (!res?.ok || !res.value || typeof res.value !== 'object') return undefined;
  const raw = res.value as { readonly asset?: unknown };
  const asset = (
    raw.asset && typeof raw.asset === 'object' ? raw.asset : res.value
  ) as LutAssetShape;
  const ext = asset.shape?.extent;
  const n = ext?.width ?? 0;
  if (
    asset.kind !== 'texture' ||
    asset.shape?.viewDimension !== '3d' ||
    !asset.data ||
    !asset.format ||
    n < 2 ||
    ext?.height !== n ||
    ext?.depth !== n
  ) {
    return undefined;
  }
  return { data: asset.data, format: asset.format, size: n };
}

export class KernelColorLutCache {
  private readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  private cached:
    | {
        readonly handle: number;
        readonly dataRef: Uint8Array;
        readonly size: number;
        readonly textureId: TextureId;
      }
    | undefined;

  constructor(assets: KernelAssetApi & KernelOwnedAssetApi) {
    this.assets = assets;
  }

  applyToCamera(
    cam: KernelStandardCameraInput,
    viewCam: KernelStandardCameraInput,
    worldAssets: unknown,
    visActive: boolean,
  ): KernelStandardCameraInput {
    if (visActive) return cam;
    const meta = viewCam as KernelStandardCameraInput & {
      readonly colorLutHandle?: number | undefined;
      readonly colorLutStrength?: number | undefined;
    };
    const handle = meta.colorLutHandle ?? 0;
    const strength = meta.colorLutStrength ?? 0;
    if (!(handle > 0) || !(strength > 0)) return cam;
    const parsed = read3dLutAsset(worldAssets, handle);
    if (!parsed) return cam;
    if (!this.cached || this.cached.handle !== handle || this.cached.dataRef !== parsed.data) {
      this.dispose();
      const created = this.assets.createTexture(
        {
          width: parsed.size,
          height: parsed.size,
          arrayLayerCount: parsed.size,
          dimension: '3d',
          format: kernelTextureFormatCode(parsed.format),
          label: `kernel.camera-color-lut.${handle}`,
        },
        parsed.data,
      );
      if (!created.ok) return cam;
      this.cached = { handle, dataRef: parsed.data, size: parsed.size, textureId: created.value };
    }
    return {
      ...cam,
      colorLutTextureId: this.cached.textureId,
      outputEffects: {
        ...cam.outputEffects,
        colorLutStrength: strength,
        colorLutSize: this.cached.size,
      },
    };
  }

  dispose(): void {
    if (this.cached) {
      this.assets.destroyTexture(this.cached.textureId);
      this.cached = undefined;
    }
  }
}
