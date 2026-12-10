// Automatic ECS `Camera.postEffects` -> `CameraPostEffectsKernelFeature` synchronization.
// Resolves cooked `post-process` domain materials from `world.assets` and drives the
// ordered fullscreen pass chain on `KernelRenderHost` without touching legacy render-graph.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readRenderArrayView } from '@forgeax/engine-ecs/projection';
import {
  type CameraPostEffectPassInput,
  type CameraPostEffectsKernelFeatureHandle,
  createCameraPostEffectsKernelFeature,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import {
  isCurrentOutputPostProcessAbi,
  type MaterialAsset,
  type MaterialParameter,
  type MaterialValue,
} from '@forgeax/engine-types';
import { Camera } from '../components/camera';

export const FEATURE_CAMERA_POST_EFFECTS = 'kernel.camera-post-effects';

export interface CameraPostEffectsHostAdapter {
  readonly hdrFormat: GPUTextureFormat;
  registerFeature(feature: KernelRenderFeature<KernelStandardPipelineFrame>): void;
  unregisterFeature(name: string): boolean;
}

interface ProjectionProgramLike {
  readonly specializationKey?: string | undefined;
  readonly abi?: unknown;
}

interface ProjectionPassLike {
  readonly name?: string | undefined;
  readonly programs?: readonly ProjectionProgramLike[] | undefined;
}

interface MaterialProjectionLike {
  readonly passes?: readonly ProjectionPassLike[] | undefined;
}

interface ShaderRegistryLike {
  materialShaderManifestEntry?(key: string):
    | {
        readonly composedWgsl?: string | undefined;
        readonly variants?: readonly { readonly composedWgsl?: string | undefined }[] | undefined;
      }
    | undefined;
  findMaterialArtifact?(
    key: string,
    purpose?: 'optional',
  ):
    | {
        readonly ok: boolean;
        readonly value?:
          | {
              readonly source?: string | undefined;
              readonly program?: { readonly source?: string | undefined } | undefined;
            }
          | undefined;
      }
    | undefined;
  materialArtifact?(key: string):
    | {
        readonly source?: string | undefined;
        readonly program?: { readonly source?: string | undefined } | undefined;
      }
    | undefined;
}

interface WorldAssetsLike {
  read?(handle: number): { readonly ok: boolean; readonly value?: unknown };
  get?(handle: number): { readonly ok: boolean; readonly value?: unknown };
  getMaterialProjectionForPayload?(material: MaterialAsset): MaterialProjectionLike | undefined;
  getMaterialProjection?(handle: number): {
    readonly ok: boolean;
    readonly value?: MaterialProjectionLike | undefined;
  };
  readonly shaderRegistry?: ShaderRegistryLike | undefined;
}

function readMaterialAsset(assets: WorldAssetsLike, handle: number): MaterialAsset | undefined {
  const res =
    typeof assets.read === 'function'
      ? assets.read(handle)
      : typeof assets.get === 'function'
        ? assets.get(handle)
        : undefined;
  if (res === undefined || !res.ok || res.value === undefined || res.value === null) {
    return undefined;
  }
  const mat = res.value as MaterialAsset;
  return mat.kind === 'material' ? mat : undefined;
}

function readMaterialProjection(
  assets: WorldAssetsLike,
  handle: number,
  material: MaterialAsset,
): MaterialProjectionLike | undefined {
  if (typeof assets.getMaterialProjectionForPayload === 'function') {
    const proj = assets.getMaterialProjectionForPayload(material);
    if (proj !== undefined) return proj;
  }
  if (typeof assets.getMaterialProjection === 'function') {
    const projRes = assets.getMaterialProjection(handle);
    if (projRes.ok && projRes.value !== undefined) return projRes.value;
  }
  return undefined;
}

function readCookedWgsl(registry: ShaderRegistryLike | undefined, key: string): string | undefined {
  if (registry === undefined) return undefined;
  const entry = registry.materialShaderManifestEntry?.(key);
  if (typeof entry?.composedWgsl === 'string' && entry.composedWgsl.length > 0) {
    return entry.composedWgsl;
  }
  const variantWgsl = entry?.variants?.[0]?.composedWgsl;
  if (typeof variantWgsl === 'string' && variantWgsl.length > 0) {
    return variantWgsl;
  }
  const found = registry.findMaterialArtifact?.(key, 'optional');
  const foundArt = found?.ok ? found.value : undefined;
  const art = foundArt ?? registry.materialArtifact?.(key);
  if (typeof art?.source === 'string' && art.source.length > 0) return art.source;
  if (typeof art?.program?.source === 'string' && art.program.source.length > 0) {
    return art.program.source;
  }
  return undefined;
}

function paramLayout(
  type: string,
): { align: number; size: number; kind: 'f32' | 'i32' | 'u32'; count: number } | undefined {
  switch (type) {
    case 'f32':
    case 'float':
      return { align: 4, size: 4, kind: 'f32', count: 1 };
    case 'i32':
    case 'int':
      return { align: 4, size: 4, kind: 'i32', count: 1 };
    case 'u32':
    case 'uint':
    case 'bool':
      return { align: 4, size: 4, kind: 'u32', count: 1 };
    case 'vec2':
    case 'vec2<f32>':
      return { align: 8, size: 8, kind: 'f32', count: 2 };
    case 'vec3':
    case 'vec3<f32>':
      return { align: 16, size: 12, kind: 'f32', count: 3 };
    case 'vec4':
    case 'vec4<f32>':
    case 'color':
      return { align: 16, size: 16, kind: 'f32', count: 4 };
    case 'mat4':
    case 'mat4x4':
    case 'mat4x4<f32>':
      return { align: 16, size: 64, kind: 'f32', count: 16 };
    default:
      return undefined;
  }
}

function writeParamValue(
  view: DataView,
  offset: number,
  kind: 'f32' | 'i32' | 'u32',
  count: number,
  raw: MaterialValue | null | undefined,
): void {
  if (count === 1) {
    const n =
      typeof raw === 'boolean'
        ? raw
          ? 1
          : 0
        : typeof raw === 'number' && Number.isFinite(raw)
          ? raw
          : 0;
    if (kind === 'i32') view.setInt32(offset, n | 0, true);
    else if (kind === 'u32') view.setUint32(offset, n >>> 0, true);
    else view.setFloat32(offset, n, true);
    return;
  }
  if (raw !== null && raw !== undefined && typeof raw === 'object' && 'length' in raw) {
    const arr = raw as ArrayLike<number>;
    const len = Math.min(count, arr.length);
    for (let i = 0; i < len; i++) {
      view.setFloat32(offset + i * 4, Number(arr[i] ?? 0), true);
    }
    if (count === 4 && arr.length === 3) {
      view.setFloat32(offset + 12, 1, true);
    }
  }
}

function packMaterialParamBytes(
  parameters: readonly MaterialParameter[] | undefined,
  values: Readonly<Record<string, MaterialValue | null | undefined>> | undefined,
): Uint8Array {
  if (parameters === undefined || parameters.length === 0) return new Uint8Array(16);
  const placements: {
    readonly offset: number;
    readonly kind: 'f32' | 'i32' | 'u32';
    readonly count: number;
    readonly raw: MaterialValue | null | undefined;
  }[] = [];
  let cursor = 0;
  for (const param of parameters) {
    const layout = paramLayout(param.type);
    if (layout === undefined) continue;
    cursor = Math.ceil(cursor / layout.align) * layout.align;
    const raw = values?.[param.name] ?? param.default;
    placements.push({ offset: cursor, kind: layout.kind, count: layout.count, raw });
    cursor += layout.size;
  }
  const byteSize = Math.max(16, Math.ceil(cursor / 16) * 16);
  const bytes = new Uint8Array(byteSize);
  const view = new DataView(bytes.buffer);
  for (const item of placements) {
    writeParamValue(view, item.offset, item.kind, item.count, item.raw);
  }
  return bytes;
}

function resolvePostEffectPass(
  assets: WorldAssetsLike,
  handle: number,
): CameraPostEffectPassInput | undefined {
  const material = readMaterialAsset(assets, handle);
  if (material === undefined || material.domain !== 'post-process') return undefined;
  const projection = readMaterialProjection(assets, handle, material);
  if (projection === undefined) return undefined;
  const passName = material.passes?.[0]?.name;
  const projPass =
    projection.passes?.find((p) => passName === undefined || p.name === passName) ??
    projection.passes?.[0];
  const program = projPass?.programs?.find(
    (p) =>
      typeof p.specializationKey === 'string' &&
      isCurrentOutputPostProcessAbi(p.abi as never) &&
      !(p.abi as { readonly systemInputs?: unknown }).systemInputs,
  );
  if (program?.specializationKey === undefined) return undefined;
  const code = readCookedWgsl(assets.shaderRegistry, program.specializationKey);
  if (code === undefined) return undefined;
  const abi = program.abi as { readonly sceneDepth?: string | undefined };
  return {
    shaderKey: program.specializationKey,
    code,
    usesDepth: abi.sceneDepth === 'before-pass',
    paramBytes: packMaterialParamBytes(material.parameters, material.values),
  };
}

function readCameraPostEffectHandles(world: World): readonly number[] {
  const q = world.query({ read: [Camera] });
  if (!q.ok) return [];
  let handles: readonly number[] = [];
  let found = false;
  q.value.forEach((row) => {
    if (found) return;
    found = true;
    const cam = row.get(Camera);
    if (cam.postProcessing === false) return;
    const view = readRenderArrayView(world, row.entity as EntityHandle, Camera, 'postEffects');
    if (view !== undefined && view.length > 0) {
      handles = Array.from(view, (h) => Number(h));
    }
  });
  return handles;
}

export class EcsCameraPostEffectsSync {
  private handle: CameraPostEffectsKernelFeatureHandle | undefined;
  private registered = false;

  sync(
    world: World,
    kernelAssets: KernelOwnedAssetApi,
    adapter: CameraPostEffectsHostAdapter,
  ): void {
    const handles = readCameraPostEffectHandles(world);
    const worldAssets = world.assets as unknown as WorldAssetsLike | undefined;
    if (handles.length === 0 || worldAssets === undefined) {
      if (this.registered) {
        adapter.unregisterFeature(FEATURE_CAMERA_POST_EFFECTS);
        this.registered = false;
      }
      this.handle?.setEffects([]);
      return;
    }

    const resolved: CameraPostEffectPassInput[] = [];
    for (const h of handles) {
      const eff = resolvePostEffectPass(worldAssets, h);
      if (eff === undefined) {
        if (this.registered) {
          adapter.unregisterFeature(FEATURE_CAMERA_POST_EFFECTS);
          this.registered = false;
        }
        this.handle?.setEffects([]);
        return;
      }
      resolved.push(eff);
    }

    if (this.handle === undefined) {
      const created = createCameraPostEffectsKernelFeature(kernelAssets, {
        name: FEATURE_CAMERA_POST_EFFECTS,
        stage: 'after-motion-blur',
        hdrFormat: adapter.hdrFormat,
        enabled: true,
      });
      if (!created.ok) return;
      this.handle = created.value;
    }

    const topologyChanged = this.handle.setEffects(resolved);
    if (!this.registered) {
      adapter.registerFeature(this.handle.feature);
      this.registered = true;
    } else if (topologyChanged) {
      adapter.unregisterFeature(FEATURE_CAMERA_POST_EFFECTS);
      adapter.registerFeature(this.handle.feature);
    }
  }

  /** Returns `true` when camera post-effects are registered and have active passes (bypass TSR fused half). */
  hasActiveEffects(): boolean {
    return this.registered && (this.handle?.hasActiveEffects() ?? false);
  }

  dispose(adapter: CameraPostEffectsHostAdapter): void {
    if (this.registered) {
      adapter.unregisterFeature(FEATURE_CAMERA_POST_EFFECTS);
      this.registered = false;
    }
    this.handle?.dispose();
    this.handle = undefined;
  }
}
