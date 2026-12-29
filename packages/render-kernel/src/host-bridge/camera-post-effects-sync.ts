import {
  isCurrentOutputPostProcessAbi,
  type MaterialAsset,
  type MaterialParameter,
  type MaterialValue,
} from '@forgeax/engine-types';
import type {
  CameraPostEffectPassInput,
  CameraPostEffectsKernelFeatureHandle,
  KernelOwnedAssetApi,
  KernelRenderFeature,
  KernelStandardPipelineFrame,
} from '../core-index.js';
import { createCameraPostEffectsKernelFeature } from '../pipeline/features/camera-post-effects-feature.js';

export const FEATURE_CAMERA_POST_EFFECTS = 'kernel.camera-post-effects';

export interface CameraPostEffectsHostAdapter {
  readonly hdrFormat: GPUTextureFormat;
  registerFeature(feature: KernelRenderFeature<KernelStandardPipelineFrame>): void;
  unregisterFeature(name: string): boolean;
  readCameraPostEffectHandles(world: unknown): readonly number[];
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
  const art = (found?.ok ? found.value : undefined) ?? registry.materialArtifact?.(key);
  if (typeof art?.source === 'string' && art.source.length > 0) return art.source;
  if (typeof art?.program?.source === 'string' && art.program.source.length > 0) {
    return art.program.source;
  }
  return undefined;
}

const PARAM_LAYOUTS: Readonly<
  Record<string, { align: number; size: number; kind: 'f32' | 'i32' | 'u32'; count: number }>
> = {
  f32: { align: 4, size: 4, kind: 'f32', count: 1 },
  float: { align: 4, size: 4, kind: 'f32', count: 1 },
  i32: { align: 4, size: 4, kind: 'i32', count: 1 },
  int: { align: 4, size: 4, kind: 'i32', count: 1 },
  u32: { align: 4, size: 4, kind: 'u32', count: 1 },
  uint: { align: 4, size: 4, kind: 'u32', count: 1 },
  bool: { align: 4, size: 4, kind: 'u32', count: 1 },
  vec2: { align: 8, size: 8, kind: 'f32', count: 2 },
  'vec2<f32>': { align: 8, size: 8, kind: 'f32', count: 2 },
  vec3: { align: 16, size: 12, kind: 'f32', count: 3 },
  'vec3<f32>': { align: 16, size: 12, kind: 'f32', count: 3 },
  vec4: { align: 16, size: 16, kind: 'f32', count: 4 },
  'vec4<f32>': { align: 16, size: 16, kind: 'f32', count: 4 },
  color: { align: 16, size: 16, kind: 'f32', count: 4 },
  mat4: { align: 16, size: 64, kind: 'f32', count: 16 },
  mat4x4: { align: 16, size: 64, kind: 'f32', count: 16 },
  'mat4x4<f32>': { align: 16, size: 64, kind: 'f32', count: 16 },
};

function writeScalarParam(
  view: DataView,
  offset: number,
  kind: 'f32' | 'i32' | 'u32',
  raw: MaterialValue | null | undefined,
): void {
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
}

function writeParamValue(
  view: DataView,
  offset: number,
  kind: 'f32' | 'i32' | 'u32',
  count: number,
  raw: MaterialValue | null | undefined,
): void {
  if (count === 1) {
    writeScalarParam(view, offset, kind, raw);
    return;
  }
  if (raw !== null && raw !== undefined && typeof raw === 'object' && 'length' in raw) {
    const arr = raw as ArrayLike<number>;
    const len = Math.min(count, arr.length);
    for (let i = 0; i < len; i++) {
      view.setFloat32(offset + i * 4, Number(arr[i] ?? 0), true);
    }
    if (count === 4 && arr.length === 3) view.setFloat32(offset + 12, 1, true);
  }
}

function packMaterialParamBytes(
  parameters: readonly MaterialParameter[] | undefined,
  values: Readonly<Record<string, MaterialValue | null | undefined>> | undefined,
): Uint8Array {
  if (!parameters?.length) return new Uint8Array(16);
  const placements: {
    readonly offset: number;
    readonly kind: 'f32' | 'i32' | 'u32';
    readonly count: number;
    readonly raw: MaterialValue | null | undefined;
  }[] = [];
  let cursor = 0;
  for (const param of parameters) {
    const layout = PARAM_LAYOUTS[param.type];
    if (layout === undefined) continue;
    cursor = Math.ceil(cursor / layout.align) * layout.align;
    const raw = values?.[param.name] ?? param.default;
    placements.push({ offset: cursor, kind: layout.kind, count: layout.count, raw });
    cursor += layout.size;
  }
  const bytes = new Uint8Array(Math.max(16, Math.ceil(cursor / 16) * 16));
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

export class KernelCameraPostEffectsSync {
  private handle: CameraPostEffectsKernelFeatureHandle | undefined;
  private registered = false;

  private disable(adapter: CameraPostEffectsHostAdapter): void {
    if (this.registered) {
      adapter.unregisterFeature(FEATURE_CAMERA_POST_EFFECTS);
      this.registered = false;
    }
    this.handle?.setEffects([]);
  }

  sync(
    world: unknown,
    kernelAssets: KernelOwnedAssetApi,
    adapter: CameraPostEffectsHostAdapter,
  ): void {
    const handles = adapter.readCameraPostEffectHandles(world);
    const worldAssets = (world as { readonly assets?: WorldAssetsLike } | null)?.assets;
    if (handles.length === 0 || worldAssets === undefined) {
      this.disable(adapter);
      return;
    }
    const resolved: CameraPostEffectPassInput[] = [];
    for (const h of handles) {
      const eff = resolvePostEffectPass(worldAssets, h);
      if (eff === undefined) {
        this.disable(adapter);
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

  hasActiveEffects(): boolean {
    return this.registered && (this.handle?.hasActiveEffects() ?? false);
  }

  dispose(adapter: CameraPostEffectsHostAdapter): void {
    this.disable(adapter);
    this.handle?.dispose();
    this.handle = undefined;
  }
}
