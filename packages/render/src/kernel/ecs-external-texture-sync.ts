// Synchronizes caller-imported `ExternalTextureSource` references (`gpu-texture` and live
// `HTMLVideoElement` / `VideoFrame`) onto `KernelSceneSource` for both `texture_external`
// custom slots (zero-copy `GPUExternalTexture` or 2D `TextureView`) and ordinary 2D material
// slots (borrowed `GPUTexture` or `copyExternalImageToTexture` video copy).

import type {
  KernelAssetApi,
  KernelExternalTextureBindingResource,
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardMaterialCustomBinding,
  TextureId,
} from '@forgeax/engine-render-kernel';
import type {
  ExternalTexture as RhiExternalTexture,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import type { MaterialAsset, MaterialValue } from '@forgeax/engine-types';
import { type ExternalTextureSource, isExternalTextureSource } from '../textures/external-texture';

export interface KernelExternalTextureResolvedView {
  readonly kind: 'textureView';
  readonly texture: Texture;
  readonly view: TextureView;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly version: number;
}

export interface KernelExternalTextureResolvedExternal {
  readonly kind: 'externalTexture';
  readonly value: RhiExternalTexture;
}

export type KernelExternalTextureResolved =
  | KernelExternalTextureResolvedView
  | KernelExternalTextureResolvedExternal;

export interface KernelExternalTextureResolver {
  resolve(
    source: ExternalTextureSource,
    slotExternal: boolean,
  ): KernelExternalTextureResolved | undefined;
  beginFrame(): void;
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
  view: TextureView | undefined;
  version: number;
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
 * - Zero-copy `texture_external` custom shader slots resolved per frame on `RhiPhysicalExecutor`.
 * - Ordinary 2D texture slots backed by borrowed RHI `TextureId`s (never destroying caller textures).
 */
export class EcsExternalTextureSync {
  private readonly source: KernelSceneSource;
  private readonly host: ExternalTextureSyncHostAdapter | undefined;
  private resolver: KernelExternalTextureResolver | undefined;
  private externalShaderRegistered = false;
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

  private resolveForExternalSlot(
    extSource: ExternalTextureSource,
  ): KernelExternalTextureBindingResource | undefined {
    const resolved = this.resolver?.resolve(extSource, true);
    if (resolved === undefined) return undefined;
    if (resolved.kind === 'externalTexture') {
      return { kind: 'externalTexture', value: resolved.value };
    }
    return { kind: 'textureView', value: resolved.view };
  }

  ensureExternalSlotBinding(
    extSource: ExternalTextureSource,
  ): ExternalSlotShaderBinding | undefined {
    const customShaderKey = this.ensureExternalUnlitShader();
    if (customShaderKey === undefined) return undefined;
    return {
      customShaderKey,
      customBindings: [
        {
          binding: 1,
          kind: 'external-texture',
          resolve: () => this.resolveForExternalSlot(extSource),
        },
      ],
    };
  }

  private applyResolvedOrdinary(
    entry: TrackedOrdinaryExternalTexture,
    resolved: KernelExternalTextureResolvedView,
  ): boolean {
    const host = this.host;
    if (
      host === undefined ||
      host.assets.registerBorrowedTexture === undefined ||
      host.assets.updateBorrowedTexture === undefined
    ) {
      return false;
    }
    if (entry.textureId === undefined) {
      const id = host.assets.registerBorrowedTexture(
        resolved.texture,
        resolved.view,
        resolved.width,
        resolved.height,
        resolved.format,
      );
      host.registerExternalTexture(entry.key, id);
      entry.textureId = id;
      entry.view = resolved.view;
      entry.version = resolved.version;
      return true;
    }
    if (entry.version !== resolved.version || entry.view !== resolved.view) {
      host.assets.updateBorrowedTexture(
        entry.textureId,
        resolved.texture,
        resolved.view,
        resolved.width,
        resolved.height,
        resolved.format,
      );
      entry.view = resolved.view;
      entry.version = resolved.version;
    }
    return false;
  }

  private releaseOrdinaryEntry(entry: TrackedOrdinaryExternalTexture): boolean {
    if (entry.textureId === undefined) return false;
    this.host?.unregisterExternalTexture(entry.key);
    this.host?.assets.unregisterBorrowedTexture?.(entry.textureId);
    entry.textureId = undefined;
    entry.view = undefined;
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
        view: undefined,
        version: -1,
        materialKeys: new Set(),
      };
      this.ordinaryEntries.set(key, entry);
    }
    entry.materialKeys.add(materialKey);
    const resolved = this.resolver?.resolve(extSource, false);
    if (resolved === undefined || resolved.kind !== 'textureView') {
      this.releaseOrdinaryEntry(entry);
      return undefined;
    }
    this.applyResolvedOrdinary(entry, resolved);
    return entry.textureId === undefined ? undefined : entry.key;
  }

  syncOrdinaryTextures(invalidateMaterial: (materialKey: number) => void): void {
    if (this.ordinaryEntries.size === 0 || this.resolver === undefined) return;
    for (const entry of this.ordinaryEntries.values()) {
      const resolved = this.resolver.resolve(entry.source, false);
      if (resolved === undefined || resolved.kind !== 'textureView') {
        if (this.releaseOrdinaryEntry(entry)) {
          for (const matKey of entry.materialKeys) invalidateMaterial(matKey);
        }
        continue;
      }
      if (this.applyResolvedOrdinary(entry, resolved)) {
        for (const matKey of entry.materialKeys) invalidateMaterial(matKey);
      }
    }
  }

  clear(): void {
    for (const entry of this.ordinaryEntries.values()) {
      this.releaseOrdinaryEntry(entry);
    }
    this.ordinaryEntries.clear();
    this.externalShaderRegistered = false;
  }
}
