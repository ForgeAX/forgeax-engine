// Synchronizes caller-imported `ExternalTextureSource` references (`gpu-texture` and live
// `HTMLVideoElement` / `VideoFrame`) onto `KernelSceneSource` for both `texture_external`
// custom slots (a `GPUExternalTexture` the kernel's device imports) and ordinary 2D material
// slots (an imported `GPUTexture` or a `copyExternalImageToTexture` video copy).

import {
  type KernelAssetApi,
  type KernelExternalImageSource,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardMaterialCustomBinding,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { MaterialAsset, MaterialValue } from '@forgeax/engine-types';
import { type ExternalTextureSource, isExternalTextureSource } from '../textures/external-texture';

/** A browser image the sync copies into a texture the kernel owns; no caller GPU object exists. */
export interface KernelExternalTextureResolvedImage {
  readonly kind: 'imageSource';
  readonly source: KernelExternalImageSource;
  readonly width: number;
  readonly height: number;
}

/** A texture id the resolver already bound in the kernel and keeps ownership of. */
export interface KernelExternalTextureResolvedKernelTexture {
  readonly kind: 'kernelTexture';
  readonly textureId: TextureId;
  readonly version: number;
}

/** An external texture the resolver imported and set on the owning kernel for this frame. */
export interface KernelExternalTextureResolvedKernelExternal {
  readonly kind: 'kernelExternal';
  readonly externalId: number;
}

export type KernelExternalTextureResolved =
  | KernelExternalTextureResolvedKernelExternal
  | KernelExternalTextureResolvedImage
  | KernelExternalTextureResolvedKernelTexture;

// TEXTURE_BINDING (0x04) | COPY_DST (0x02) | RENDER_ATTACHMENT (0x10)
const IMAGE_COPY_TEXTURE_USAGE = 0x04 | 0x02 | 0x10;

export interface KernelExternalTextureResolver {
  resolve(
    source: ExternalTextureSource,
    slotExternal: boolean,
  ): KernelExternalTextureResolved | undefined;
  beginFrame(): void;
  /**
   * Whether `source` is a browser image that the kernel's own WebGPU device imports as a
   * `GPUExternalTexture` each frame. False for caller GPU textures and on WebGL2.
   */
  bindsKernelExternal?(source: ExternalTextureSource): boolean;
}

export interface ExternalTextureSyncHostAdapter {
  readonly assets: KernelAssetApi;
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void;
  unregisterExternalTexture(key: KernelResourceKey): boolean;
}

export interface ExternalSlotShaderBinding {
  readonly customShaderKey: KernelResourceKey;
  readonly customBindings: readonly KernelStandardMaterialCustomBinding[];
}

const EXTERNAL_UNLIT_SHADER_KEY = 'ecs:external-texture:unlit';

const EXTERNAL_UNLIT_WGSL = /* wgsl */ `
struct ViewUniform {
  view_proj: mat4x4<f32>,
};
struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(1) var t_external: texture_external;
@group(1) @binding(2) var s_external: sampler;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  var out: VsOut;
  out.pos = u_view.view_proj * (obj.world * vec4<f32>(pos, 1.0));
  out.uv = uv;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSampleBaseClampToEdge(t_external, s_external, in.uv);
}
`;

interface TrackedOrdinaryExternalTexture {
  readonly key: string;
  readonly source: ExternalTextureSource;
  textureId: TextureId | undefined;
  version: number;
  /** Set while `textureId` names a kernel texture this sync created for an image source. */
  imageCopy: { readonly width: number; readonly height: number } | undefined;
  /** Set while `textureId` names a texture the resolver bound and releases itself. */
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
  if (params === undefined || params.length === 0) return undefined;
  const values = asset.values;
  if (values === undefined) return undefined;
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (param === undefined || param.type !== 'texture_external') continue;
    const ext = extractExternalTextureSource(values[param.name]);
    if (ext !== undefined) return ext;
  }
  return undefined;
}

/**
 * Manages `ExternalTextureSource` bindings for `EcsAssetSync`:
 * - Zero-copy `texture_external` custom shader slots resolved per frame by the kernel.
 * - Ordinary 2D texture slots backed by texture ids the resolver imported or by image copies.
 */
export class EcsExternalTextureSync {
  private readonly source: KernelSceneSource;
  private readonly host: ExternalTextureSyncHostAdapter | undefined;
  private resolver: KernelExternalTextureResolver | undefined;
  private externalShaderRegistered = false;
  /** `texture_external` slots whose frames an owning kernel binds by the source's id. */
  private readonly kernelExternalSlots = new Map<
    string,
    { readonly source: ExternalTextureSource; bound: boolean }
  >();
  private readonly ordinaryEntries = new Map<string, TrackedOrdinaryExternalTexture>();

  constructor(source: KernelSceneSource, host?: ExternalTextureSyncHostAdapter) {
    this.source = source;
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

  /** Whether the kernel's own WebGPU device binds `source` as an imported external texture. */
  private kernelBindsExternal(source: ExternalTextureSource): boolean {
    return (
      this.host?.assets.setExternalTexture !== undefined &&
      this.resolver?.bindsKernelExternal?.(source) === true
    );
  }

  /**
   * Whether `texture_external` slots sample the kernel's own copy of the source as an ordinary
   * 2D texture. True on a kernel that owns its device, except for a browser image its WebGPU
   * device imports as an external texture.
   */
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
    if (customShaderKey === undefined) return undefined;
    if (!this.kernelBindsExternal(extSource)) return undefined;
    const key = externalSourceCacheKey(extSource);
    if (!this.kernelExternalSlots.has(key)) {
      this.kernelExternalSlots.set(key, { source: extSource, bound: false });
    }
    return {
      customShaderKey,
      customBindings: [{ binding: 1, kind: 'external-texture', externalId: extSource.id }],
    };
  }

  /**
   * Imports this frame's image for every `texture_external` slot on a kernel that binds
   * external textures by id. The browser expires an import after the task, so this runs on
   * every frame before submission.
   */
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

  /**
   * Copies a browser image into a kernel texture of its size, replacing the texture when the
   * size changes. Returns whether the entry's texture id changed.
   */
  private applyResolvedImage(
    entry: TrackedOrdinaryExternalTexture,
    resolved: KernelExternalTextureResolvedImage,
  ): boolean {
    const assets = this.host?.assets;
    const host = this.host;
    if (host === undefined || assets?.copyExternalImageToTexture === undefined) return false;
    let changed = false;
    const copy = entry.imageCopy;
    if (
      entry.textureId === undefined ||
      copy === undefined ||
      copy.width !== resolved.width ||
      copy.height !== resolved.height
    ) {
      this.releaseOrdinaryEntry(entry);
      const created = assets.createTexture({
        width: resolved.width,
        height: resolved.height,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: IMAGE_COPY_TEXTURE_USAGE,
        label: 'ecs.external-image-copy',
      });
      if (!created.ok) return false;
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

  /** Publishes a texture id the resolver owns. Returns whether the entry's id changed. */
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
      this.host?.assets.destroyTexture(entry.textureId);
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
    if (entry === undefined) {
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
    if (resolved === undefined || resolved.kind === 'kernelExternal') {
      this.releaseOrdinaryEntry(entry);
      return undefined;
    }
    this.applyResolved(entry, resolved);
    return entry.textureId === undefined ? undefined : entry.key;
  }

  syncOrdinaryTextures(invalidateMaterial: (materialKey: number) => void): void {
    this.syncKernelExternalSlots();
    if (this.ordinaryEntries.size === 0 || this.resolver === undefined) return;
    for (const entry of this.ordinaryEntries.values()) {
      const resolved = this.resolver.resolve(entry.source, false);
      if (resolved === undefined || resolved.kind === 'kernelExternal') {
        if (this.releaseOrdinaryEntry(entry)) {
          for (const matKey of entry.materialKeys) invalidateMaterial(matKey);
        }
        continue;
      }
      if (this.applyResolved(entry, resolved)) {
        for (const matKey of entry.materialKeys) invalidateMaterial(matKey);
      }
    }
  }

  clear(): void {
    for (const entry of this.ordinaryEntries.values()) {
      this.releaseOrdinaryEntry(entry);
    }
    this.ordinaryEntries.clear();
    for (const slot of this.kernelExternalSlots.values()) {
      if (slot.bound) this.host?.assets.setExternalTexture?.(slot.source.id, undefined);
    }
    this.kernelExternalSlots.clear();
    this.externalShaderRegistered = false;
  }
}
