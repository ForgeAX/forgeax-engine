// Synchronizes caller-imported ExternalTextureSource references (gpu-texture and live
// HTMLVideoElement / VideoFrame) and 3D Camera Color LUTs onto KernelSceneSource.

import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import type {
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardCameraInput,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
} from '@forgeax/engine-shader/kernel-srp';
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

interface TrackedOrdinaryExternalTexture {
  readonly key: string;
  readonly source: ExternalTextureSource;
  textureId: TextureId | undefined;
  version: number;
  imageCopy: { readonly width: number; readonly height: number } | undefined;
  resolverOwned: boolean;
  readonly materialKeys: Set<number>;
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

  constructor(source: KernelSceneSource, host?: ExternalTextureSyncHostAdapter) {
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
  ): ExternalSlotShaderBinding | undefined {
    const customShaderKey = this.ensureExternalUnlitShader();
    if (customShaderKey === undefined || !this.kernelBindsExternal(extSource)) return undefined;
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
    materialKey: number,
  ): Partial<KernelStandardMaterialInput> | undefined {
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
    if (binding === undefined) return undefined;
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

  private applyResolvedImage(
    entry: TrackedOrdinaryExternalTexture,
    resolved: KernelExternalTextureResolvedImage,
  ): boolean {
    const host = this.host;
    const assets = host?.assets;
    if (!host || !assets?.copyExternalImageToTexture) return false;
    let changed = false;
    const copy = entry.imageCopy;
    if (
      entry.textureId === undefined ||
      !copy ||
      copy.width !== resolved.width ||
      copy.height !== resolved.height
    ) {
      this.releaseOrdinaryEntry(entry);
      const created = assets.createTexture?.({
        width: resolved.width,
        height: resolved.height,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: IMAGE_COPY_TEXTURE_USAGE,
        label: 'ecs.external-image-copy',
      });
      if (!created?.ok) return false;
      host.registerExternalTexture(entry.key, created.value);
      entry.textureId = created.value;
      entry.imageCopy = { width: resolved.width, height: resolved.height };
      changed = true;
    }
    assets.copyExternalImageToTexture(
      entry.textureId,
      resolved.source,
      resolved.width,
      resolved.height,
    );
    return changed;
  }

  private applyResolvedKernelTexture(
    entry: TrackedOrdinaryExternalTexture,
    resolved: KernelExternalTextureResolvedKernelTexture,
  ): boolean {
    if (entry.resolverOwned && entry.textureId === resolved.textureId) return false;
    this.releaseOrdinaryEntry(entry);
    this.host?.registerExternalTexture(entry.key, resolved.textureId);
    entry.textureId = resolved.textureId;
    entry.version = resolved.version;
    entry.resolverOwned = true;
    return true;
  }

  private applyResolved(
    entry: TrackedOrdinaryExternalTexture,
    resolved: KernelExternalTextureResolvedImage | KernelExternalTextureResolvedKernelTexture,
  ): boolean {
    if (resolved.kind === 'kernelTexture') return this.applyResolvedKernelTexture(entry, resolved);
    if (entry.resolverOwned) this.releaseOrdinaryEntry(entry);
    return this.applyResolvedImage(entry, resolved);
  }

  private releaseOrdinaryEntry(entry: TrackedOrdinaryExternalTexture): boolean {
    if (entry.textureId === undefined) return false;
    this.host?.unregisterExternalTexture(entry.key);
    if (entry.resolverOwned) {
      entry.resolverOwned = false;
    } else {
      this.host?.assets.destroyTexture?.(entry.textureId);
      entry.imageCopy = undefined;
    }
    entry.textureId = undefined;
    entry.version = -1;
    return true;
  }

  ensureOrdinaryTexture(
    extSource: ExternalTextureSource,
    materialKey: number,
  ): KernelResourceKey | undefined {
    const key = externalSourceCacheKey(extSource);
    let entry = this.ordinaryEntries.get(key);
    if (!entry) {
      entry = {
        key,
        source: extSource,
        textureId: undefined,
        version: -1,
        imageCopy: undefined,
        resolverOwned: false,
        materialKeys: new Set(),
      };
      this.ordinaryEntries.set(key, entry);
    }
    entry.materialKeys.add(materialKey);
    const resolved = this.resolver?.resolve(extSource, false);
    if (!resolved || resolved.kind === 'kernelExternal') {
      this.releaseOrdinaryEntry(entry);
      return undefined;
    }
    this.applyResolved(entry, resolved);
    return entry.textureId === undefined ? undefined : entry.key;
  }

  syncOrdinaryTextures(invalidateMaterial: (materialKey: number) => void): void {
    this.syncKernelExternalSlots();
    if (this.ordinaryEntries.size === 0 || !this.resolver) return;
    for (const entry of this.ordinaryEntries.values()) {
      const resolved = this.resolver.resolve(entry.source, false);
      if (!resolved || resolved.kind === 'kernelExternal') {
        if (this.releaseOrdinaryEntry(entry)) {
          for (const mk of entry.materialKeys) invalidateMaterial(mk);
        }
        continue;
      }
      if (this.applyResolved(entry, resolved)) {
        for (const mk of entry.materialKeys) invalidateMaterial(mk);
      }
    }
  }

  clear(): void {
    for (const entry of this.ordinaryEntries.values()) this.releaseOrdinaryEntry(entry);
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
