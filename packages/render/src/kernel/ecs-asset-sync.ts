import { parseKtx2, transcodeBasis, transcodeKtx2 } from '@forgeax/engine-codec';
import { VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-graphics-extras';
// Automatic, revision-tracked synchronization of ECS `AssetRegistry` meshes, materials, and
// textures into a `KernelSceneSource` partition. Eliminates manual `host.registerMesh` /
// `host.registerMaterial` boilerplate when driving ordinary ECS scenes on `KernelRenderHost`.

import {
  findMaterialPassProgram,
  type MaterialRenderProjection,
} from '@forgeax/engine-assets-runtime';
import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { Time, type World } from '@forgeax/engine-ecs';
import { copyMeshAttribute, meshAttributeWindow } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  createMaterialArtifactDigest,
  materialProgramContextForPass,
} from '@forgeax/engine-pack/material-cook';
import {
  type KernelMeshVertexStreamDesc,
  type KernelPrimitiveTopology,
  type KernelResourceKey,
  type KernelSamplerDesc,
  type KernelSceneSource,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardSubmeshInput,
  packKernelMeshVertices,
} from '@forgeax/engine-render-kernel';
import {
  createMaterialProgramArtifactReceipt,
  retainMaterialRuntimeArtifact,
} from '@forgeax/engine-shader';
import {
  type AssetHandle,
  type GpuTextureAsset,
  type MaterialAsset,
  type MaterialTextureValue,
  type MaterialValue,
  type MeshAsset,
  type MeshLodLevel,
  materialValuesToLinearRuntime,
  type ParamSchemaEntry,
  RenderQueue,
  type SamplerAsset,
  type TextureAsset,
} from '@forgeax/engine-types';
import { renderMaterialContext } from '../extract/material-context';
import { resolveRenderTargetMaterialSource } from '../targets/material-source';
import {
  type CanvasTextureSource,
  canvasTextureState,
  isCanvasTextureSource,
} from '../textures/canvas-texture';
import { renderTextureSourceKey } from '../textures/source-token';
import {
  type CustomSamplerParamBinding,
  type CustomSurfaceResolution,
  type CustomTextureParamBinding,
  EcsCustomSurfaceSync,
  type MaterialArtifactLike,
  type ShaderSourceProviderLike,
} from './ecs-custom-surface-sync';
import {
  type EcsExternalTextureSync,
  extractExternalTextureSource,
  findExternalTextureParamSource,
} from './ecs-external-texture-sync';
import type { EcsGpuTextureSync, GpuTextureBakeRegistryLike } from './ecs-gpu-texture-sync';
import type { MeshLodChainLevel, MeshLodChainMeta } from './ecs-lod-sync';
import { EcsMaterialVariantsSync, extractMaterialStencilMeta } from './ecs-material-variants-sync';

const KERNEL_MATERIAL_COLOR_SCHEMA: readonly ParamSchemaEntry[] = Object.freeze([
  { name: 'baseColor', type: 'color' },
  { name: 'emissive', type: 'vec3', colorSpace: 'srgb' },
  { name: 'specularColor', type: 'vec3', colorSpace: 'srgb' },
  { name: 'sheenColor', type: 'vec3', colorSpace: 'srgb' },
  { name: 'diffuseTransmissionColor', type: 'vec3', colorSpace: 'srgb' },
  { name: 'colorTint', type: 'vec4', colorSpace: 'srgb' },
  { name: 'tintColor', type: 'color' },
]);

function normalizeMaterialValuesToLinear(
  asset: MaterialAsset,
): Readonly<Record<string, MaterialValue | null>> {
  if (asset.values === undefined) return {};
  const authored = (asset.parameters ?? []) as readonly ParamSchemaEntry[];
  const authoredNames = new Set(authored.map((entry) => entry.name));
  const schema =
    authored.length > 0
      ? [
          ...authored,
          ...KERNEL_MATERIAL_COLOR_SCHEMA.filter((entry) => !authoredNames.has(entry.name)),
        ]
      : KERNEL_MATERIAL_COLOR_SCHEMA;
  return materialValuesToLinearRuntime(asset.values, schema, asset.colorSpace);
}

interface MaterialProjectionProgramLike {
  readonly specializationKey?: string | undefined;
  readonly address?: string | undefined;
  readonly context?:
    | {
        readonly backend?: string | undefined;
        readonly pass?: string | undefined;
        readonly capability?: string | undefined;
      }
    | undefined;
}

interface MaterialProjectionTemplateSourcesLike {
  readonly engine?: Readonly<Record<string, string>> | undefined;
  readonly project?: Readonly<Record<string, string>> | undefined;
}

export interface ActiveMediumSurfaceArtifact {
  readonly material: string;
  readonly specializationKey: string;
  readonly variantSet: string | undefined;
  readonly layoutIdentity: string;
  readonly receiptIdentity: string;
  readonly receiptGeneration: number;
  readonly directEntry: string;
  readonly sceneIndexEntry: string;
}

interface MaterialProjectionLike {
  readonly specializationKey?: string | undefined;
  readonly publicationGeneration?: number | undefined;
  readonly passes?:
    | readonly {
        readonly name?: string | undefined;
        readonly module?: string | undefined;
        readonly vertexEntry?: string | undefined;
        readonly fragmentEntry?: string | undefined;
        readonly programs?: readonly MaterialProjectionProgramLike[] | undefined;
      }[]
    | undefined;
  readonly sourceTemplate?:
    | {
        readonly sources?: MaterialProjectionTemplateSourcesLike | undefined;
      }
    | undefined;
}

interface MaterialArtifactRegistryLike {
  get?(key: string): unknown;
  register?(artifact: unknown): unknown;
}

interface AssetRegistryLike extends GpuTextureBakeRegistryLike {
  /** @internal */
  _getMetrics?(): { increment(name: string): void } | null;
  readonly shaderRegistry?: ShaderSourceProviderLike | undefined;
  getMaterialArtifact?(identifier: string): MaterialArtifactLike | undefined;
  readonly materialArtifactRegistry?: MaterialArtifactRegistryLike | undefined;
  getMaterialProjectionForPayload?(material: MaterialAsset): MaterialProjectionLike | undefined;
  getMaterialProjection?(handle: AssetHandle): {
    readonly ok: boolean;
    readonly value?: MaterialProjectionLike | undefined;
  };
}

function getMaterialProjection(
  registry: AssetRegistryLike,
  key: number,
  asset: MaterialAsset,
): MaterialProjectionLike | undefined {
  const direct = registry.getMaterialProjectionForPayload?.(asset);
  if (direct !== undefined) return direct;
  if (typeof registry.getMaterialProjection === 'function') {
    const res = registry.getMaterialProjection(key as AssetHandle);
    if (res.ok) return res.value;
  }
  return undefined;
}

const resolveMaterialProjection = getMaterialProjection;

function selectForwardPassIndices(asset: MaterialAsset): readonly number[] {
  const passes = 'passes' in asset ? asset.passes : undefined;
  if (!Array.isArray(passes) || passes.length === 0) return [0];
  const selected: number[] = [];
  for (let i = 0; i < passes.length; i++) {
    const pass = passes[i];
    if (pass === undefined) continue;
    const lightMode = (pass.renderState?.tags as Readonly<Record<string, unknown>> | undefined)
      ?.LightMode;
    if (
      lightMode === 'Forward' ||
      lightMode === 'TransmissionBack' ||
      (lightMode === undefined &&
        pass.name !== 'ShadowCaster' &&
        pass.name !== 'Overlay' &&
        pass.name !== 'DepthOnly')
    ) {
      selected.push(i);
    }
  }
  return selected.length > 0 ? selected : [0];
}

function readRegistryMaterialArtifact(
  registry: AssetRegistryLike,
  artifactKey: string,
): MaterialArtifactLike | undefined {
  const direct = registry.getMaterialArtifact?.(artifactKey);
  if (direct !== undefined) return direct;
  const found = registry.shaderRegistry?.findMaterialArtifact?.(artifactKey, 'optional');
  if (found?.ok === true && found.value !== undefined) return found.value;
  return registry.shaderRegistry?.materialArtifact?.(artifactKey);
}

function resolvePassCookedArtifactKey(
  registry: AssetRegistryLike,
  key: number,
  asset: MaterialAsset,
  passIndex: number,
): string | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const isMedium =
    (asset as { readonly surface?: { readonly model?: string } }).surface?.model ===
    'single-layer-medium';
  const proj = getMaterialProjection(registry, key, asset);
  if (Array.isArray(passes) && passes.length > 0) {
    const pass = passes[passIndex];
    if (pass !== undefined) {
      const explicitCooked = (pass as { readonly cookedProgramKey?: unknown }).cookedProgramKey;
      if (typeof explicitCooked === 'string' && explicitCooked.length > 0) {
        return explicitCooked;
      }
      const projPass =
        proj?.passes?.find((p) => p.name !== undefined && p.name === pass.name) ??
        proj?.passes?.[passIndex];
      const programs = projPass?.programs;
      if (Array.isArray(programs) && programs.length > 0) {
        const preferred =
          programs.find(
            (p) =>
              p.context?.backend === 'webgpu' &&
              (p.address === undefined || p.address === 'direct') &&
              p.context?.capability === 'storage-buffer' &&
              typeof p.specializationKey === 'string',
          ) ??
          programs.find(
            (p) =>
              p.context?.backend === 'webgpu' &&
              (p.address === undefined || p.address === 'direct') &&
              typeof p.specializationKey === 'string',
          ) ??
          programs.find((p) => typeof p.specializationKey === 'string');
        if (preferred?.specializationKey !== undefined) return preferred.specializationKey;
      }
      const templateId = proj?.specializationKey;
      const targetMod = projPass?.module ?? pass.program?.module;
      const ids = registry.shaderRegistry?.materialShaderIdentifiers?.();
      if (templateId !== undefined && targetMod !== undefined && ids !== undefined) {
        let fallbackKey: string | undefined;
        for (const id of ids) {
          const art = readRegistryMaterialArtifact(registry, id);
          if (art?.metadata?.templateIdentity === templateId && art.metadata.module === targetMod) {
            if (art.metadata.backend === 'webgpu' || art.metadata.backend === undefined) return id;
            fallbackKey ??= id;
          }
        }
        if (fallbackKey !== undefined) return fallbackKey;
      }
    }
  }
  if (passIndex === 0 && (isMedium || (Array.isArray(passes) && passes.length === 1))) {
    const allPrograms =
      proj?.passes?.flatMap((p) => (Array.isArray(p?.programs) ? p.programs : [])) ?? [];
    if (allPrograms.length === 0) {
      return typeof proj?.specializationKey === 'string' && proj.specializationKey.length > 0
        ? proj.specializationKey
        : undefined;
    }
    const preferred =
      allPrograms.find(
        (p) =>
          (p.context?.pass === 'forward' || p.context?.pass === 'color') &&
          (p.address === undefined || p.address === 'direct') &&
          p.context?.backend === 'webgpu' &&
          typeof p.specializationKey === 'string',
      ) ?? allPrograms.find((p) => typeof p.specializationKey === 'string');
    return preferred?.specializationKey ?? proj?.specializationKey;
  }
  return undefined;
}

interface ResolvedShadowCasterArtifact {
  readonly key: string;
  readonly source: string;
  readonly vertexEntry: string;
}

function readMaterialArtifactSource(art: MaterialArtifactLike | undefined): string | undefined {
  if (art === undefined) return undefined;
  if (typeof art.source === 'string' && art.source.length > 0) return art.source;
  const progSrc = art.program?.source;
  if (typeof progSrc === 'string' && progSrc.length > 0) return progSrc;
  if (art.bytes instanceof Uint8Array && art.bytes.byteLength > 0) {
    return new TextDecoder().decode(art.bytes);
  }
  return undefined;
}

function resolveShadowVertexEntry(explicitEntry: string | undefined, source: string): string {
  if (typeof explicitEntry === 'string' && explicitEntry.length > 0) return explicitEntry;
  const vsMatch = /@vertex\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(source);
  return vsMatch?.[1] ?? 'vs_main';
}

function resolveShadowCasterCookedArtifact(
  registry: AssetRegistryLike,
  key: number,
  asset: MaterialAsset,
): ResolvedShadowCasterArtifact | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const shadowPass = Array.isArray(passes)
    ? passes.find(
        (p) =>
          p.name === 'ShadowCaster' ||
          (p.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.LightMode ===
            'ShadowCaster',
      )
    : undefined;
  const proj = getMaterialProjection(registry, key, asset);
  const projPass = proj?.passes?.find(
    (p) => p.name === 'ShadowCaster' || (shadowPass !== undefined && p.name === shadowPass.name),
  );
  // Stock Standard materials without an explicit authored ShadowCaster pass or custom surface
  // cast shadows through the built-in kernel shadow-caster PSOs, so prewarming per-material
  // cooked ShadowCaster shaders only burns synchronous cold-frame pipeline compilations.
  if (shadowPass === undefined && asset.surface === undefined) return undefined;
  if (shadowPass === undefined && projPass === undefined) return undefined;
  const explicitEntry = shadowPass?.program?.vertexEntry ?? projPass?.vertexEntry;
  const programs = projPass?.programs;
  if (Array.isArray(programs) && programs.length > 0) {
    const preferred =
      programs.find(
        (p) =>
          p.context?.backend === 'webgpu' &&
          (p.address === undefined || p.address === 'direct') &&
          typeof p.specializationKey === 'string',
      ) ?? programs.find((p) => typeof p.specializationKey === 'string');
    if (preferred?.specializationKey !== undefined) {
      const art = readRegistryMaterialArtifact(registry, preferred.specializationKey);
      const source = readMaterialArtifactSource(art);
      if (source !== undefined) {
        return {
          key: preferred.specializationKey,
          source,
          vertexEntry: resolveShadowVertexEntry(explicitEntry, source),
        };
      }
    }
  }
  const baseContext = renderMaterialContext({
    backendKind: 'webgpu',
    storageBuffer: true,
  }).materialContext;
  if (proj !== undefined && projPass !== undefined && baseContext !== undefined) {
    try {
      const shadowCtx = materialProgramContextForPass(baseContext, 'ShadowCaster');
      const selected = findMaterialPassProgram(
        proj as unknown as MaterialRenderProjection,
        projPass.name ?? 'ShadowCaster',
        shadowCtx,
        'direct',
        false,
      );
      if (selected?.specializationKey !== undefined) {
        const art = readRegistryMaterialArtifact(registry, selected.specializationKey);
        const source = readMaterialArtifactSource(art);
        if (source !== undefined) {
          return {
            key: selected.specializationKey,
            source,
            vertexEntry: resolveShadowVertexEntry(selected.entry ?? explicitEntry, source),
          };
        }
      }
    } catch {
      // Fall through to scanning already-installed material shader identifiers.
    }
  }
  const templateId = proj?.specializationKey;
  const targetMod = projPass?.module ?? shadowPass?.program?.module;
  const ids = registry.shaderRegistry?.materialShaderIdentifiers?.();
  if (templateId !== undefined && targetMod !== undefined && ids !== undefined) {
    let fallback: ResolvedShadowCasterArtifact | undefined;
    for (const id of ids) {
      const art = readRegistryMaterialArtifact(registry, id);
      if (art?.metadata?.templateIdentity !== templateId || art.metadata.module !== targetMod) {
        continue;
      }
      const source = readMaterialArtifactSource(art);
      if (source === undefined) continue;
      const candidate: ResolvedShadowCasterArtifact = {
        key: id,
        source,
        vertexEntry: resolveShadowVertexEntry(explicitEntry, source),
      };
      if (art.metadata.backend === 'webgpu' || art.metadata.backend === undefined) {
        return candidate;
      }
      fallback ??= candidate;
    }
    return fallback;
  }
  return undefined;
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryLike>;
  if (typeof reg.revision !== 'function' || typeof reg.snapshot !== 'function') {
    return undefined;
  }
  return reg as AssetRegistryLike;
}

function readSnapshotAsset<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

function extractColor4(
  val: MaterialValue | null | undefined,
  fallback: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  return [
    Number(val[0] ?? fallback[0]),
    Number(val[1] ?? fallback[1]),
    Number(val[2] ?? fallback[2]),
    val.length >= 4 ? Number(val[3] ?? fallback[3]) : fallback[3],
  ];
}

function extractColor3(
  val: MaterialValue | null | undefined,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  return [
    Number(val[0] ?? fallback[0]),
    Number(val[1] ?? fallback[1]),
    Number(val[2] ?? fallback[2]),
  ];
}

function extractScalar(val: MaterialValue | null | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function extractVec4(
  val: MaterialValue | null | undefined,
  fallback: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  if (val !== null && val !== undefined && typeof val === 'object' && 'length' in val) {
    const arr = val as ArrayLike<number>;
    if (arr.length >= 4) {
      return [
        Number(arr[0] ?? fallback[0]),
        Number(arr[1] ?? fallback[1]),
        Number(arr[2] ?? fallback[2]),
        Number(arr[3] ?? fallback[3]),
      ];
    }
  }
  return fallback;
}

function computeSpriteUvTransform(
  region: readonly [number, number, number, number],
  flipX: boolean,
  flipY: boolean,
): readonly [number, number, number, number, number, number] {
  let rx = region[0];
  let ry = region[1];
  let rw = region[2];
  let rh = region[3];
  if (flipX) {
    rx += rw;
    rw = -rw;
  }
  if (flipY) {
    ry += rh;
    rh = -rh;
  }
  // Match `forgeax::sprite` (`packages/shader/src/sprite.wgsl` `resolveSpriteVertex`):
  // `uv_eff = (in.uv.x, 1 - in.uv.y)`, `uv_atlas = uv_eff * region.zw + region.xy`,
  // so `uv_atlas.y = (-rh) * in.uv.y + (ry + rh)`.
  return [rw, 0, 0, -rh, rx, ry + rh];
}

function extractSpriteSlicesAndMode(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): readonly [number, number, number, number] | undefined {
  if (values.slicesAndMode !== undefined) {
    const s = extractVec4(values.slicesAndMode, [0, 0, 0, 0]);
    if (s[0] !== 0 || s[1] !== 0 || s[2] !== 0 || s[3] !== 0) return s;
    return undefined;
  }
  if (values.slices !== undefined) {
    const s = extractVec4(values.slices, [0, 0, 0, 0]);
    if (s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 0) return undefined;
    const isTile = extractScalar(values.sliceMode, 0) !== 0;
    return [
      Math.abs(s[0]),
      Math.abs(s[1]),
      Math.abs(s[2]),
      isTile ? -Math.abs(s[3]) : Math.abs(s[3]),
    ];
  }
  return undefined;
}

function buildSpriteNineSliceMeshInput(
  meshKey: KernelResourceKey,
  slicesAndMode: readonly [number, number, number, number],
  pivotX: number,
  pivotY: number,
): KernelStandardMeshInput {
  const absL = Math.abs(slicesAndMode[0]);
  const absT = Math.abs(slicesAndMode[1]);
  const absR = Math.abs(slicesAndMode[2]);
  const absB = Math.abs(slicesAndMode[3]);
  const isTile = slicesAndMode[3] < 0;
  const uPosArr = [0, absL, 1 - absR, 1];
  const vPosArr = [0, absT, 1 - absB, 1];
  const midU = 1 - absL - absR;
  const midV = 1 - absT - absB;
  const uUvArr = isTile ? [0, absL, absL + 2 * midU, absL + 2 * midU + absR] : uPosArr;
  const vUvArr = isTile ? [0, absT, absT + 2 * midV, absT + 2 * midV + absB] : vPosArr;
  const positions = new Float32Array(16 * 3);
  const normals = new Float32Array(16 * 3);
  const uvs = new Float32Array(16 * 2);
  for (let j = 0; j < 4; j++) {
    const vPosEff = 1 - (vPosArr[j] ?? 0);
    const vUv = vUvArr[j] ?? 0;
    for (let i = 0; i < 4; i++) {
      const idx = j * 4 + i;
      positions[idx * 3] = (uPosArr[i] ?? 0) - pivotX;
      positions[idx * 3 + 1] = vPosEff - pivotY;
      positions[idx * 3 + 2] = 0;
      normals[idx * 3] = 0;
      normals[idx * 3 + 1] = 0;
      normals[idx * 3 + 2] = 1;
      uvs[idx * 2] = uUvArr[i] ?? 0;
      uvs[idx * 2 + 1] = vUv;
    }
  }
  const indices = new Uint16Array(9 * 6);
  let cursor = 0;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const v00 = row * 4 + col;
      const v10 = v00 + 1;
      const v01 = v00 + 4;
      const v11 = v01 + 1;
      indices[cursor++] = v00;
      indices[cursor++] = v01;
      indices[cursor++] = v10;
      indices[cursor++] = v10;
      indices[cursor++] = v01;
      indices[cursor++] = v11;
    }
  }
  const vertices = packKernelMeshVertices(positions, normals, uvs);
  return {
    key: meshKey,
    vertices,
    indices,
    boundsMin: [-pivotX, -pivotY, -0.001],
    boundsMax: [1 - pivotX, 1 - pivotY, 0.001],
  };
}

interface ResolvedTextureShape {
  readonly width: number;
  readonly height: number;
  readonly is3d: boolean;
  readonly isCube: boolean;
  readonly layerCount: number | undefined;
}

function resolveTextureShape(asset: TextureAsset): ResolvedTextureShape | undefined {
  const shape = asset.shape as {
    readonly viewDimension?: '2d' | '2d-array' | '3d' | 'cube' | 'cube-array' | string;
    readonly width?: number;
    readonly height?: number;
    readonly extent?: {
      readonly width?: number;
      readonly height?: number;
      readonly depth?: number;
      readonly layers?: number;
    };
  };
  const width = shape.width ?? shape.extent?.width ?? 0;
  const height = shape.height ?? shape.extent?.height ?? 0;
  if (width <= 0 || height <= 0 || asset.data.byteLength === 0) return undefined;
  const is3d = shape.viewDimension === '3d';
  const isCube = shape.viewDimension === 'cube';
  if (isCube && (width !== height || shape.extent?.layers !== 6)) return undefined;
  const layerCount = is3d
    ? Math.max(1, shape.extent?.depth ?? 1)
    : shape.viewDimension === '2d-array' || isCube
      ? Math.max(1, shape.extent?.layers ?? 1)
      : undefined;
  return { width, height, is3d, isCube, layerCount };
}

function swizzleBgra8ToRgba8(data: Uint8Array): Uint8Array {
  const pixels = new Uint8Array(data.byteLength);
  for (let i = 0; i < data.byteLength; i += 4) {
    pixels[i] = data[i + 2] as number;
    pixels[i + 1] = data[i + 1] as number;
    pixels[i + 2] = data[i] as number;
    pixels[i + 3] = data[i + 3] as number;
  }
  return pixels;
}

function isSpriteMaterialAsset(asset: MaterialAsset): boolean {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const modName = passes?.[0]?.program?.module ?? '';
  return (
    modName === 'forgeax::sprite' ||
    modName.endsWith('::sprite') ||
    modName === 'forgeax::sprite-lit' ||
    modName.endsWith('::sprite-lit')
  );
}

function isSpriteLitMaterialAsset(asset: MaterialAsset): boolean {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const modName = passes?.[0]?.program?.module ?? '';
  return modName === 'forgeax::sprite-lit' || modName.endsWith('::sprite-lit');
}

interface SpriteMaterialMeta {
  readonly revision: number;
  readonly baseInput: KernelStandardMaterialInput;
  readonly pivotX: number;
  readonly pivotY: number;
  readonly flipX: boolean;
  readonly flipY: boolean;
  readonly nineSliceMeshKey?: KernelResourceKey | undefined;
}

function extractTextureHandle(val: MaterialValue | null | undefined): AssetHandle | undefined {
  if (typeof val === 'number' && val > 0) return val as unknown as AssetHandle;
  if (val !== null && typeof val === 'object' && 'texture' in val) {
    const tex = (val as MaterialTextureValue).texture;
    if (typeof tex === 'number' && tex > 0) return tex as unknown as AssetHandle;
  }
  return undefined;
}

function extractCanvasTextureSource(
  val: MaterialValue | null | undefined,
): CanvasTextureSource | undefined {
  if (val === null || val === undefined || typeof val !== 'object') return undefined;
  if (isCanvasTextureSource(val)) return val;
  if ('source' in val) {
    const src = (val as { readonly source?: unknown }).source;
    if (isCanvasTextureSource(src)) return src;
  }
  return undefined;
}

function readCanvasPixelsRgba(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  flipY: boolean,
): { readonly width: number; readonly height: number; readonly data: Uint8Array } | undefined {
  const width = Math.max(0, canvas.width | 0);
  const height = Math.max(0, canvas.height | 0);
  if (width <= 0 || height <= 0) return undefined;
  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (ctx === null) return undefined;
  const src = ctx.getImageData(0, 0, width, height).data;
  if (!flipY) {
    return { width, height, data: new Uint8Array(src.buffer, src.byteOffset, src.byteLength) };
  }
  const rowBytes = width * 4;
  const flipped = new Uint8Array(src.byteLength);
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * rowBytes;
    flipped.set(src.subarray(srcRow, srcRow + rowBytes), y * rowBytes);
  }
  return { width, height, data: flipped };
}

interface TrackedCanvasTexture {
  key: string;
  readonly source: CanvasTextureSource;
  readonly sourceKey: string;
  version: number;
  width: number;
  height: number;
  readonly publishedMode: boolean;
  readonly materialKeys: Set<number>;
  cleanupAbort?: (() => void) | undefined;
}

export interface PublishedCanvasFrameInput {
  readonly id: string;
  readonly flipY: boolean;
  readonly version: number;
  readonly disposed: boolean;
  readonly snapshot?: 'replace' | 'reuse' | undefined;
  readonly frame?: VideoFrame | undefined;
}

interface TextureUvScrollSpec {
  readonly sx: number;
  readonly sy: number;
  readonly ox: number;
  readonly oy: number;
  readonly rot: number;
  readonly scrollX: number;
  readonly scrollY: number;
}

function extractTextureUvScrollSpec(
  val: MaterialValue | null | undefined,
): TextureUvScrollSpec | undefined {
  if (val === null || val === undefined || typeof val !== 'object' || !('coordinates' in val)) {
    return undefined;
  }
  const xf = (
    val as {
      readonly coordinates?: {
        readonly transform?: {
          readonly scale?: readonly [number, number];
          readonly offset?: readonly [number, number];
          readonly rotation?: number;
          readonly scroll?: readonly [number, number];
        };
      };
    }
  ).coordinates?.transform;
  if (xf === undefined) return undefined;
  const scrollX = xf.scroll?.[0] ?? 0;
  const scrollY = xf.scroll?.[1] ?? 0;
  if (scrollX === 0 && scrollY === 0) return undefined;
  return {
    sx: xf.scale?.[0] ?? 1,
    sy: xf.scale?.[1] ?? 1,
    ox: xf.offset?.[0] ?? 0,
    oy: xf.offset?.[1] ?? 0,
    rot: xf.rotation ?? 0,
    scrollX,
    scrollY,
  };
}

function computeScrolledUvTransform(
  spec: TextureUvScrollSpec,
  elapsedSeconds: number,
): readonly [number, number, number, number, number, number] {
  const c = Math.cos(spec.rot);
  const s = Math.sin(spec.rot);
  const ox = spec.ox + spec.scrollX * elapsedSeconds;
  const oy = spec.oy + spec.scrollY * elapsedSeconds;
  return [spec.sx * c, spec.sx * s, -spec.sy * s, spec.sy * c, ox, oy];
}

function extractSamplerHandle(val: MaterialValue | null | undefined): AssetHandle | undefined {
  if (val === null || val === undefined || typeof val !== 'object' || !('sampler' in val)) {
    return undefined;
  }
  const s = (val as { readonly sampler?: unknown }).sampler;
  return typeof s === 'number' && s > 0 ? (s as unknown as AssetHandle) : undefined;
}

function readWorldElapsedSeconds(world: World): number {
  if (typeof world.hasResource === 'function' && !world.hasResource(Time)) return 0;
  try {
    const t = world.getResource(Time) as { readonly elapsed?: unknown } | undefined;
    return typeof t?.elapsed === 'number' && Number.isFinite(t.elapsed) ? t.elapsed : 0;
  } catch {
    return 0;
  }
}

function primaryUvTextureCandidate(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): MaterialValue | null | undefined {
  return (
    values.baseColorTexture ??
    values.displacementTexture ??
    values.normalTexture ??
    values.bumpTexture ??
    values.metallicRoughnessTexture ??
    values.occlusionTexture
  );
}

const MATERIAL_CLIP_PLANE_NAMES = [
  'clippingPlaneA',
  'clippingPlaneB',
  'clippingPlaneC',
  'clippingPlaneD',
  'clippingPlaneE',
  'clippingPlaneF',
] as const;

function extractMaterialClippingFields(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Pick<KernelStandardMaterialInput, 'clippingPlanes' | 'clippingIntersection' | 'clipShadows'> {
  const ctrl = values.clippingControl;
  if (!Array.isArray(ctrl) && !ArrayBuffer.isView(ctrl)) return {};
  const seq = ctrl as ArrayLike<number>;
  const count = Math.min(6, Math.max(0, Math.round(Number(seq[0] ?? 0))));
  if (count === 0) return {};
  const planes: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    const raw = values[MATERIAL_CLIP_PLANE_NAMES[i] as string];
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      const p = raw as ArrayLike<number>;
      planes.push([Number(p[0] ?? 0), Number(p[1] ?? 0), Number(p[2] ?? 0), Number(p[3] ?? 0)]);
    }
  }
  if (planes.length === 0) return {};
  return {
    clippingPlanes: planes,
    ...(Number(seq[1] ?? 0) > 0.5 ? { clippingIntersection: true } : {}),
    ...(Number(seq[2] ?? 0) > 0.5 ? { clipShadows: true } : {}),
  };
}

function extractNormalScalePair(val: MaterialValue | null | undefined): {
  readonly normalScale: number;
  readonly normalScaleY: number | undefined;
} {
  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    const seq = val as ArrayLike<number>;
    const sx = Number(seq[0] ?? 1);
    return { normalScale: sx, normalScaleY: Number(seq[1] ?? sx) };
  }
  return { normalScale: extractScalar(val, 1), normalScaleY: undefined };
}

function extractTextureUvTransform(
  val: MaterialValue | null | undefined,
): readonly [number, number, number, number, number, number] | undefined {
  if (val === null || val === undefined || typeof val !== 'object' || !('coordinates' in val)) {
    return undefined;
  }
  const coords = (
    val as {
      readonly coordinates?: {
        readonly transform?: {
          readonly scale?: readonly [number, number];
          readonly offset?: readonly [number, number];
          readonly rotation?: number;
        };
      };
    }
  ).coordinates;
  const xf = coords?.transform;
  if (xf === undefined) return undefined;
  const sx = xf.scale?.[0] ?? 1;
  const sy = xf.scale?.[1] ?? 1;
  const ox = xf.offset?.[0] ?? 0;
  const oy = xf.offset?.[1] ?? 0;
  const rot = xf.rotation ?? 0;
  if (sx === 1 && sy === 1 && ox === 0 && oy === 0 && rot === 0) return undefined;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return [sx * c, sx * s, -sy * s, sy * c, ox, oy];
}

function isMeshTopology(value: unknown): value is KernelPrimitiveTopology {
  return (
    value === 'triangle-list' ||
    value === 'line-list' ||
    value === 'line-strip' ||
    value === 'point-list' ||
    value === 'triangle-strip'
  );
}

function copyWindowVec3(
  win: ReturnType<typeof meshAttributeWindow>,
  vertexCount: number,
  fallbackY: number,
): Float32Array {
  const out = new Float32Array(vertexCount * 3);
  if (win === undefined) {
    if (fallbackY !== 0) {
      for (let i = 0; i < vertexCount; i++) out[i * 3 + 1] = fallbackY;
    }
    return out;
  }
  const { data, offset, stride } = win;
  for (let i = 0; i < vertexCount; i++) {
    const base = offset + i * stride;
    out[i * 3] = data[base] ?? 0;
    out[i * 3 + 1] = data[base + 1] ?? fallbackY;
    out[i * 3 + 2] = data[base + 2] ?? 0;
  }
  return out;
}

function copyWindowVec2(
  win: ReturnType<typeof meshAttributeWindow>,
  vertexCount: number,
): Float32Array {
  const out = new Float32Array(vertexCount * 2);
  if (win === undefined) return out;
  const { data, offset, stride } = win;
  for (let i = 0; i < vertexCount; i++) {
    const base = offset + i * stride;
    out[i * 2] = data[base] ?? 0;
    out[i * 2 + 1] = data[base + 1] ?? 0;
  }
  return out;
}

function isKernel12FloatInterleaved(
  verts: Float32Array,
  posWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
  normWin: ReturnType<typeof meshAttributeWindow>,
  uvWin: ReturnType<typeof meshAttributeWindow>,
  tanWin: ReturnType<typeof meshAttributeWindow>,
): boolean {
  return (
    posWin.data === verts &&
    posWin.stride === 12 &&
    posWin.offset === 0 &&
    normWin !== undefined &&
    normWin.data === verts &&
    normWin.stride === 12 &&
    normWin.offset === 3 &&
    uvWin !== undefined &&
    uvWin.data === verts &&
    uvWin.stride === 12 &&
    uvWin.offset === 6 &&
    tanWin !== undefined &&
    tanWin.data === verts &&
    tanWin.stride === 12 &&
    tanWin.offset === 8
  );
}

function readWeightScale(data: ArrayLike<number>): number {
  if (data instanceof Uint8Array) return 1 / 255;
  if (data instanceof Uint16Array) return 1 / 65535;
  return 1;
}

function packSkinnedVertices20(
  base12: Float32Array,
  vertexCount: number,
  jointWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
  weightWin: NonNullable<ReturnType<typeof meshAttributeWindow>>,
): Float32Array {
  const out = new Float32Array(vertexCount * 20);
  const jData = jointWin.data;
  const wData = weightWin.data;
  const wScale = readWeightScale(wData);
  for (let i = 0; i < vertexCount; i++) {
    const src12 = i * 12;
    const dst = i * 20;
    for (let k = 0; k < 12; k++) out[dst + k] = base12[src12 + k] ?? 0;
    const jb = jointWin.offset + i * jointWin.stride;
    out[dst + 12] = jData[jb] ?? 0;
    out[dst + 13] = jData[jb + 1] ?? 0;
    out[dst + 14] = jData[jb + 2] ?? 0;
    out[dst + 15] = jData[jb + 3] ?? 0;
    const wb = weightWin.offset + i * weightWin.stride;
    const w0 = (wData[wb] ?? 0) * wScale;
    const w1 = (wData[wb + 1] ?? 0) * wScale;
    const w2 = (wData[wb + 2] ?? 0) * wScale;
    const w3 = (wData[wb + 3] ?? 0) * wScale;
    const wSum = w0 + w1 + w2 + w3;
    const invSum = wSum > 1e-6 ? 1 / wSum : 0;
    out[dst + 16] = invSum > 0 ? w0 * invSum : 1;
    out[dst + 17] = invSum > 0 ? w1 * invSum : 0;
    out[dst + 18] = invSum > 0 ? w2 * invSum : 0;
    out[dst + 19] = invSum > 0 ? w3 * invSum : 0;
  }
  return out;
}

function writeTangentsOrVertexColors(
  packed: Float32Array,
  vertexCount: number,
  tanWin: ReturnType<typeof meshAttributeWindow>,
  colorWin: ReturnType<typeof meshAttributeWindow>,
): void {
  if (colorWin !== undefined) {
    const { data, offset, stride, components } = colorWin;
    const scale = readWeightScale(data);
    for (let i = 0; i < vertexCount; i++) {
      const src = offset + i * stride;
      const dst = i * 12 + 8;
      packed[dst] = (data[src] ?? 1) * scale;
      packed[dst + 1] = components >= 2 ? (data[src + 1] ?? 1) * scale : (data[src] ?? 1) * scale;
      packed[dst + 2] = components >= 3 ? (data[src + 2] ?? 1) * scale : (data[src] ?? 1) * scale;
      // Tangent.w > 1.5 signals vertex color to KernelStandardSceneRenderer shaders;
      // 3.0 + clamp(alpha, 0, 1) preserves vertex alpha without widening the 12-float vertex stride.
      const vAlpha = components >= 4 ? Math.max(0, Math.min(1, (data[src + 3] ?? 1) * scale)) : 1;
      packed[dst + 3] = 3.0 + vAlpha;
    }
    return;
  }
  if (tanWin !== undefined && tanWin.components >= 4) {
    const { data, offset, stride } = tanWin;
    for (let i = 0; i < vertexCount; i++) {
      const src = offset + i * stride;
      const dst = i * 12 + 8;
      packed[dst] = data[src] ?? 1;
      packed[dst + 1] = data[src + 1] ?? 0;
      packed[dst + 2] = data[src + 2] ?? 0;
      packed[dst + 3] = data[src + 3] ?? 1;
    }
  }
}

function packSplitStaticMeshStreams(
  base12: Float32Array,
  vertexCount: number,
  colorWin: ReturnType<typeof meshAttributeWindow>,
): {
  readonly splitVertexData: Float32Array;
  readonly vertexStreams: readonly KernelMeshVertexStreamDesc[];
} {
  const hasColor = colorWin !== undefined;
  const split = new Float32Array(vertexCount * (hasColor ? 16 : 12));
  const posBase = 0;
  const ntBase = vertexCount * 3;
  const uvBase = vertexCount * 10;
  const colBase = vertexCount * 12;
  const colData = colorWin?.data;
  const colOffset = colorWin?.offset ?? 0;
  const colStride = colorWin?.stride ?? 0;
  const colComponents = colorWin?.components ?? 0;
  const colScale = colData !== undefined ? readWeightScale(colData) : 1;
  for (let v = 0; v < vertexCount; v++) {
    const src = v * 12;
    const pDst = posBase + v * 3;
    split[pDst] = base12[src] ?? 0;
    split[pDst + 1] = base12[src + 1] ?? 0;
    split[pDst + 2] = base12[src + 2] ?? 0;
    const ntDst = ntBase + v * 7;
    split[ntDst] = base12[src + 3] ?? 0;
    split[ntDst + 1] = base12[src + 4] ?? 0;
    split[ntDst + 2] = base12[src + 5] ?? 0;
    split[ntDst + 3] = base12[src + 8] ?? 1;
    split[ntDst + 4] = base12[src + 9] ?? 0;
    split[ntDst + 5] = base12[src + 10] ?? 0;
    split[ntDst + 6] = base12[src + 11] ?? 1;
    const uvDst = uvBase + v * 2;
    split[uvDst] = base12[src + 6] ?? 0;
    split[uvDst + 1] = base12[src + 7] ?? 0;
    if (colData !== undefined) {
      const cSrc = colOffset + v * colStride;
      const cDst = colBase + v * 4;
      const r = (colData[cSrc] ?? 1) * colScale;
      split[cDst] = r;
      split[cDst + 1] = colComponents >= 2 ? (colData[cSrc + 1] ?? 1) * colScale : r;
      split[cDst + 2] = colComponents >= 3 ? (colData[cSrc + 2] ?? 1) * colScale : r;
      split[cDst + 3] = colComponents >= 4 ? (colData[cSrc + 3] ?? 1) * colScale : 1;
    }
  }
  const streams: KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: vertexCount * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: vertexCount * 12,
      size: vertexCount * 28,
      arrayStride: 28,
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x4' },
      ],
    },
    {
      offset: vertexCount * 40,
      size: vertexCount * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
  ];
  if (hasColor) {
    streams.push({
      offset: vertexCount * 48,
      size: vertexCount * 16,
      arrayStride: 16,
      attributes: [{ shaderLocation: 13, offset: 0, format: 'float32x4' }],
    });
  }
  return { splitVertexData: split, vertexStreams: streams };
}

/** The vertex bytes uploaded for a mesh asset: twelve floats per vertex (position, normal,
 * uv, then tangent or, with vertex colors, color.rgb and w = 3 + alpha), plus joints and weights
 * when skinned. */
export function buildKernelVerticesFromMeshAsset(
  mesh: MeshAsset,
  uvChannel: 'uv' | 'uv1' = 'uv',
): {
  readonly vertices: Float32Array;
  readonly skinned: boolean;
  readonly hasVertexColors: boolean;
  readonly splitVertexData?: Float32Array;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
} {
  const posWin = meshAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count <= 0) {
    return { vertices: mesh.vertices, skinned: false, hasVertexColors: false };
  }
  const normWin = meshAttributeWindow(mesh, 'normal');
  const uvWin =
    uvChannel === 'uv1'
      ? (meshAttributeWindow(mesh, 'uv1') ?? meshAttributeWindow(mesh, 'uv'))
      : meshAttributeWindow(mesh, 'uv');
  const tanWin = meshAttributeWindow(mesh, 'tangent');
  const colorWin = meshAttributeWindow(mesh, 'color');
  const jointWin = meshAttributeWindow(mesh, 'skinIndex');
  const weightWin = meshAttributeWindow(mesh, 'skinWeight');
  const skinned = jointWin !== undefined && weightWin !== undefined;
  const hasVertexColors = colorWin !== undefined;

  let base12: Float32Array;
  if (
    uvChannel === 'uv' &&
    !hasVertexColors &&
    isKernel12FloatInterleaved(mesh.vertices, posWin, normWin, uvWin, tanWin)
  ) {
    base12 = mesh.vertices;
  } else {
    const vertexCount = posWin.count;
    const positions = copyWindowVec3(posWin, vertexCount, 0);
    const unpackedNormals =
      normWin === undefined && mesh.attributes.tangentFrame !== undefined
        ? copyMeshAttribute(mesh, 'normal')
        : undefined;
    const normals =
      unpackedNormals instanceof Float32Array && unpackedNormals.length >= vertexCount * 3
        ? unpackedNormals
        : copyWindowVec3(normWin, vertexCount, 1);
    const unpackedTangents =
      tanWin === undefined && colorWin === undefined && mesh.attributes.tangentFrame !== undefined
        ? copyMeshAttribute(mesh, 'tangent')
        : undefined;
    const effectiveTanWin =
      unpackedTangents instanceof Float32Array && unpackedTangents.length >= vertexCount * 4
        ? { data: unpackedTangents, offset: 0, stride: 4, components: 4, count: vertexCount }
        : tanWin;
    const uvs = copyWindowVec2(uvWin, vertexCount);
    base12 = packKernelMeshVertices(positions, normals, uvs);
    writeTangentsOrVertexColors(base12, vertexCount, effectiveTanWin as typeof tanWin, colorWin);
  }
  if (!skinned) {
    const split =
      posWin.count > 0 && base12.length >= posWin.count * 12
        ? packSplitStaticMeshStreams(base12, posWin.count, colorWin)
        : undefined;
    return {
      vertices: base12,
      skinned: false,
      hasVertexColors,
      ...(split === undefined ? {} : split),
    };
  }
  return {
    vertices: packSkinnedVertices20(base12, posWin.count, jointWin, weightWin),
    skinned: true,
    hasVertexColors,
  };
}

function buildSubmeshInputs(mesh: MeshAsset): readonly KernelStandardSubmeshInput[] | undefined {
  if (mesh.submeshes === undefined || mesh.submeshes.length === 0) return undefined;
  const isIndexed = mesh.indices !== undefined && mesh.indices.length > 0;
  const out: KernelStandardSubmeshInput[] = [];
  for (const sub of mesh.submeshes) {
    if (isIndexed) {
      out.push({
        firstIndex: sub.indexOffset,
        indexCount: sub.indexCount,
        baseVertex: 0,
      });
    } else {
      const vCount =
        typeof sub.vertexCount === 'number' && sub.vertexCount > 0
          ? sub.vertexCount
          : sub.indexCount;
      out.push({
        firstVertex: sub.indexOffset,
        vertexCount: vCount,
      });
    }
  }
  return out;
}

function resolveMaterialPassQueue(pass0: unknown, rsQueue: unknown): number | undefined {
  const pass0Queue = (pass0 as { readonly queue?: unknown } | undefined)?.queue;
  const rawQueue =
    typeof pass0Queue === 'number' ? pass0Queue : typeof rsQueue === 'number' ? rsQueue : undefined;
  return rawQueue !== undefined && rawQueue > 0 ? rawQueue : undefined;
}

function isPremultipliedBlendState(
  blend:
    | { readonly color?: { readonly srcFactor?: unknown; readonly dstFactor?: unknown } }
    | null
    | undefined,
): boolean {
  return (
    blend !== undefined &&
    blend !== null &&
    typeof blend === 'object' &&
    blend.color?.srcFactor === 'one' &&
    blend.color?.dstFactor === 'one-minus-src-alpha'
  );
}

function unpremultiplyBaseColor(
  baseColor: readonly [number, number, number, number],
  premultiplied: boolean,
): readonly [number, number, number, number] {
  if (!premultiplied) return baseColor;
  const a = baseColor[3];
  if (a <= 1e-6 || Math.abs(a - 1) <= 1e-6) return baseColor;
  return [baseColor[0] / a, baseColor[1] / a, baseColor[2] / a, a];
}

function isAdditiveBlendState(
  blend: { readonly color?: { readonly dstFactor?: unknown } } | null | undefined,
): boolean {
  return (
    blend !== undefined &&
    blend !== null &&
    typeof blend === 'object' &&
    blend.color?.dstFactor === 'one'
  );
}

function resolveMaterialRenderFlags(
  mat: MaterialAsset,
  passIndex = 0,
): {
  readonly unlit: boolean;
  readonly cullMode: 'back' | 'front' | 'none' | undefined;
  readonly doubleSided: boolean;
  readonly transparent: boolean;
  readonly additive: boolean;
  readonly premultiplied: boolean;
  readonly depthWrite: boolean | undefined;
  readonly depthTest: boolean | undefined;
  readonly depthCompare: GPUCompareFunction | undefined;
  readonly depthBias: number | undefined;
  readonly depthBiasSlopeScale: number | undefined;
  readonly depthBiasClamp: number | undefined;
  readonly noBlending: boolean | undefined;
  readonly fog: boolean | undefined;
  readonly queue: number | undefined;
  readonly forwardOnlyInDeferred: boolean;
} {
  const passes = 'passes' in mat ? mat.passes : undefined;
  let hasForwardPass = false;
  let hasDeferredPass = false;
  if (Array.isArray(passes)) {
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i];
      const pName = p?.name?.toLowerCase();
      const lm = (p?.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.LightMode;
      if (pName === 'deferred' || pName === 'gbuffer' || lm === 'Deferred' || lm === 'GBuffer') {
        hasDeferredPass = true;
      }
      if (pName === 'forward' || lm === 'Forward') {
        hasForwardPass = true;
      }
    }
  }
  const pass0 = passes?.[passIndex] ?? passes?.[0];
  const modName = pass0?.program?.module ?? '';
  const unlit = modName.includes('unlit');
  const rs = pass0?.renderState as
    | {
        readonly cullMode?: unknown;
        readonly depthWriteEnabled?: unknown;
        readonly depthCompare?: unknown;
        readonly depthBias?: unknown;
        readonly depthBiasSlopeScale?: unknown;
        readonly depthBiasClamp?: unknown;
        readonly fog?: unknown;
        readonly queue?: unknown;
        readonly blend?:
          | { readonly color?: { readonly srcFactor?: unknown; readonly dstFactor?: unknown } }
          | null
          | undefined;
      }
    | undefined;
  const rawCull = rs?.cullMode;
  const cullMode =
    rawCull === 'none' || rawCull === 'front' || rawCull === 'back' ? rawCull : undefined;
  const doubleSided = cullMode === 'none';
  const queue = resolveMaterialPassQueue(pass0, rs?.queue);
  const blend = rs?.blend;
  const hasBlend = blend !== undefined && blend !== null;
  const inTransparentQueue = (queue ?? 0) >= RenderQueue.Transparent;
  const additive = isAdditiveBlendState(blend);
  const premultiplied = isPremultipliedBlendState(blend);
  const transparent = inTransparentQueue || hasBlend;
  const depthWrite = typeof rs?.depthWriteEnabled === 'boolean' ? rs.depthWriteEnabled : undefined;
  const depthTest = rs?.depthCompare === 'always' ? false : undefined;
  const rawCompare = rs?.depthCompare;
  const depthCompare: GPUCompareFunction | undefined =
    rawCompare === 'less'
      ? 'greater'
      : rawCompare === 'less-equal'
        ? 'greater-equal'
        : rawCompare === 'greater'
          ? 'less'
          : rawCompare === 'greater-equal'
            ? 'less-equal'
            : undefined;
  // Authored depthBias follows Standard-Z; Reverse-Z negates hardware depthBias & slope scale.
  const depthBias =
    typeof rs?.depthBias === 'number' && rs.depthBias !== 0 ? -rs.depthBias : undefined;
  const depthBiasSlopeScale =
    typeof rs?.depthBiasSlopeScale === 'number' && rs.depthBiasSlopeScale !== 0
      ? -rs.depthBiasSlopeScale
      : undefined;
  const depthBiasClamp =
    typeof rs?.depthBiasClamp === 'number' && rs.depthBiasClamp !== 0
      ? -rs.depthBiasClamp
      : undefined;
  const noBlending = inTransparentQueue && !hasBlend ? true : undefined;
  const fog = typeof rs?.fog === 'boolean' ? rs.fog : undefined;
  return {
    unlit,
    cullMode,
    doubleSided,
    transparent,
    additive,
    premultiplied,
    depthWrite,
    depthTest,
    depthCompare,
    depthBias,
    depthBiasSlopeScale,
    depthBiasClamp,
    noBlending,
    fog,
    queue,
    forwardOnlyInDeferred: !unlit && !transparent && hasForwardPass && !hasDeferredPass,
  };
}

function buildMaterialRenderStateFields(
  flags: ReturnType<typeof resolveMaterialRenderFlags>,
): Pick<
  KernelStandardMaterialInput,
  | 'unlit'
  | 'doubleSided'
  | 'cullMode'
  | 'depthWrite'
  | 'depthTest'
  | 'depthCompare'
  | 'depthBias'
  | 'depthBiasSlopeScale'
  | 'depthBiasClamp'
  | 'noBlending'
  | 'fog'
  | 'queue'
  | 'forwardOnlyInDeferred'
> {
  return {
    unlit: flags.unlit,
    doubleSided: flags.doubleSided,
    cullMode: flags.cullMode,
    depthWrite: flags.depthWrite,
    ...(flags.depthTest === undefined ? {} : { depthTest: flags.depthTest }),
    ...(flags.depthCompare === undefined ? {} : { depthCompare: flags.depthCompare }),
    ...(flags.depthBias === undefined ? {} : { depthBias: flags.depthBias }),
    ...(flags.depthBiasSlopeScale === undefined
      ? {}
      : { depthBiasSlopeScale: flags.depthBiasSlopeScale }),
    ...(flags.depthBiasClamp === undefined ? {} : { depthBiasClamp: flags.depthBiasClamp }),
    ...(flags.noBlending === undefined ? {} : { noBlending: flags.noBlending }),
    ...(flags.fog === undefined ? {} : { fog: flags.fog }),
    ...(flags.queue === undefined ? {} : { queue: flags.queue }),
    ...(flags.forwardOnlyInDeferred ? { forwardOnlyInDeferred: true } : {}),
  };
}

function computeLocalAabb(
  asset: MeshAsset,
  vertices: Float32Array,
  skinned: boolean,
): Float32Array {
  if (asset.aabb !== undefined && asset.aabb.length >= 6) {
    return new Float32Array([
      asset.aabb[0] ?? -1,
      asset.aabb[1] ?? -1,
      asset.aabb[2] ?? -1,
      asset.aabb[3] ?? 1,
      asset.aabb[4] ?? 1,
      asset.aabb[5] ?? 1,
    ]);
  }
  const stride = skinned ? 16 : 12;
  if (vertices.length < stride) return new Float32Array([-1, -1, -1, 1, 1, 1]);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 2 < vertices.length; i += stride) {
    const x = vertices[i] as number;
    const y = vertices[i + 1] as number;
    const z = vertices[i + 2] as number;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return Number.isFinite(minX)
    ? new Float32Array([minX, minY, minZ, maxX, maxY, maxZ])
    : new Float32Array([-1, -1, -1, 1, 1, 1]);
}

function resolveLodMeshHandle(
  world: World,
  registry: AssetRegistryLike,
  ref: MeshLodLevel['mesh'],
): AssetHandle | undefined {
  if (typeof ref === 'number') return ref > 0 ? (ref as AssetHandle) : undefined;
  const guid = typeof ref === 'string' ? ref : AssetGuid.format(ref);
  const direct = registry.findByGuid?.(guid);
  if (direct !== undefined) return direct;
  const owner = (world as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] }).assets;
  if (owner === undefined) return undefined;
  const resolved = runtimeAssetReference(owner, guid);
  return resolved === undefined ? undefined : (resolved as AssetHandle);
}

function buildMeshInput(
  key: KernelResourceKey,
  asset: MeshAsset,
  uvChannel: 'uv' | 'uv1' = 'uv',
): KernelStandardMeshInput {
  const built = buildKernelVerticesFromMeshAsset(asset, uvChannel);
  const submeshes = buildSubmeshInputs(asset);
  const firstTopo = asset.submeshes?.[0]?.topology;
  const aabb = asset.aabb;
  return {
    key,
    vertices: built.vertices,
    ...(built.skinned ? { skinned: true } : {}),
    ...(built.splitVertexData === undefined ? {} : { splitVertexData: built.splitVertexData }),
    ...(built.vertexStreams === undefined ? {} : { vertexStreams: built.vertexStreams }),
    ...(asset.indices === undefined ? {} : { indices: asset.indices }),
    ...(isMeshTopology(firstTopo) ? { topology: firstTopo } : {}),
    ...(submeshes === undefined ? {} : { submeshes }),
    ...(aabb !== undefined && aabb.length >= 6
      ? {
          boundsMin: [aabb[0] ?? -1, aabb[1] ?? -1, aabb[2] ?? -1] as const,
          boundsMax: [aabb[3] ?? 1, aabb[4] ?? 1, aabb[5] ?? 1] as const,
        }
      : {}),
  };
}

function extractMeshDefaultMaterials(asset: MeshAsset): readonly (AssetHandle | undefined)[] {
  const slots = asset.materialSlots;
  if (slots === undefined || slots.length === 0) return [];
  const submeshes = asset.submeshes;
  if (submeshes !== undefined && submeshes.length > 0) {
    const out: (AssetHandle | undefined)[] = new Array(submeshes.length);
    for (let i = 0; i < submeshes.length; i++) {
      const slotIdx = submeshes[i]?.materialSlot ?? i;
      const def = slots[slotIdx]?.defaultMaterial;
      out[i] = typeof def === 'number' && def > 0 ? (def as unknown as AssetHandle) : undefined;
    }
    return out;
  }
  const out: (AssetHandle | undefined)[] = [];
  for (let i = 0; i < slots.length; i++) {
    const def = slots[i]?.defaultMaterial;
    out.push(typeof def === 'number' && def > 0 ? (def as unknown as AssetHandle) : undefined);
  }
  return out;
}

function extractPhysicalMaterialFields(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Partial<KernelStandardMaterialInput> {
  const clearcoat = extractScalar(values.clearcoat, 0);
  const clearcoatRoughness = extractScalar(values.clearcoatRoughness, 0);
  const sheenColor = extractColor3(values.sheenColor, [0, 0, 0]);
  const hasSheen = sheenColor[0] > 0 || sheenColor[1] > 0 || sheenColor[2] > 0;
  const sheenRoughness = extractScalar(values.sheenRoughness, 1);
  const ior = extractScalar(values.ior, 1.5);
  const transmission = extractScalar(values.transmission, 0);
  const thickness = extractScalar(values.thickness, 0);
  const attenuationColor = extractColor3(values.attenuationColor, [1, 1, 1]);
  const hasAttenuationColor =
    attenuationColor[0] !== 1 || attenuationColor[1] !== 1 || attenuationColor[2] !== 1;
  const rawAttenDist = extractScalar(values.attenuationDistance, Number.POSITIVE_INFINITY);
  const hasAttenDist = Number.isFinite(rawAttenDist) && rawAttenDist > 0;
  const anisotropy = extractScalar(values.anisotropyStrength ?? values.anisotropy, 0);
  const anisotropyRotation = extractScalar(values.anisotropyRotation, 0);
  const specularIntensity = extractScalar(values.specular ?? values.specularIntensity, 1);
  const specularColor = extractColor3(values.specularColor, [1, 1, 1]);
  const hasSpecularColor =
    specularColor[0] !== 1 || specularColor[1] !== 1 || specularColor[2] !== 1;
  const envMapIntensity = extractScalar(values.envMapIntensity, 1);
  const rawProfileShape = values.profileShapeMm as ArrayLike<number> | undefined;
  const scatterMask = extractScalar(values.scatterMask, 0);
  const subsurfaceProfileMm: readonly [number, number, number] | undefined =
    rawProfileShape !== undefined && rawProfileShape.length >= 3
      ? [
          Number(rawProfileShape[0]) || 0,
          Number(rawProfileShape[1]) || 0,
          Number(rawProfileShape[2]) || 0,
        ]
      : undefined;
  const hasSubsurface =
    subsurfaceProfileMm !== undefined &&
    scatterMask > 0 &&
    (subsurfaceProfileMm[0] > 0 || subsurfaceProfileMm[1] > 0 || subsurfaceProfileMm[2] > 0);
  return {
    ...(clearcoat > 0 ? { clearcoat, clearcoatRoughness } : {}),
    ...(hasSheen ? { sheen: 1, sheenColor, sheenRoughness } : {}),
    ...(ior !== 1.5 ? { ior } : {}),
    ...(transmission > 0 ? { transmission } : {}),
    ...(thickness > 0 ? { thickness } : {}),
    ...(hasAttenuationColor ? { attenuationColor } : {}),
    ...(hasAttenDist ? { attenuationDistance: rawAttenDist } : {}),
    ...(anisotropy > 0 ? { anisotropy, anisotropyRotation } : {}),
    ...(specularIntensity !== 1 ? { specularIntensity } : {}),
    ...(hasSpecularColor ? { specularColor } : {}),
    ...(envMapIntensity !== 1 ? { envMapIntensity } : {}),
    ...(hasSubsurface ? { subsurfaceProfileMm, subsurfaceScatterMask: scatterMask } : {}),
    ...(extractScalar(values.alphaHash, 0) > 0.5 ? { alphaHash: true } : {}),
    ...(extractScalar(values.alphaToCoverage, 0) > 0.5 ? { alphaToCoverage: true } : {}),
    ...(extractScalar(values.vertexColors, 1) > 0.5 ? { vertexColors: true } : {}),
  };
}

function float32Equal(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface EcsMeshSubmeshMeta {
  readonly indexed: boolean;
  readonly firstElement: number;
  readonly elementCount: number;
  readonly materialSlot: number;
}

/**
 * Lazily mirrors `AssetRegistry` meshes, materials, and textures referenced by ECS entities
 * into a `KernelSceneSource`, tracking per-handle revisions so unchanged assets incur O(1) cost.
 */

interface DecodedKtx2Entry {
  readonly rev: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

interface DecodedVideoPixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly stamp: number;
}

interface TrackedVideoTexture {
  readonly key: number;
  readonly handle: AssetHandle;
  uploadedStamp: number;
  pendingStamp: number;
  decoded: DecodedVideoPixels | undefined;
  hasPlaceholder: boolean;
  version: number;
  texKey: KernelResourceKey;
  readonly materialKeys: Set<number>;
}

function isWebCodecsVideoFrame(source: unknown): source is VideoFrame {
  return typeof VideoFrame !== 'undefined' && source instanceof VideoFrame;
}

function unpackStridedRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  offset: number,
  stride: number,
): Uint8Array {
  if (stride === width * 4 && offset === 0 && buf.byteLength === width * height * 4) return buf;
  const tight = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const start = offset + y * stride;
    tight.set(buf.subarray(start, start + width * 4), y * width * 4);
  }
  return tight;
}

function convertNativePlanesToRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  offset: number,
  stride: number,
  swapRB: boolean,
  opaqueA: boolean,
): Uint8Array {
  const tight = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowStart = offset + y * stride;
    const dstStart = y * width * 4;
    for (let x = 0; x < width; x++) {
      const si = rowStart + x * 4;
      const di = dstStart + x * 4;
      tight[di] = buf[swapRB ? si + 2 : si] ?? 0;
      tight[di + 1] = buf[si + 1] ?? 0;
      tight[di + 2] = buf[swapRB ? si : si + 2] ?? 0;
      tight[di + 3] = opaqueA ? 255 : (buf[si + 3] ?? 255);
    }
  }
  return tight;
}

async function copyVideoFrameRgba(
  cloned: VideoFrame,
  stamp: number,
): Promise<DecodedVideoPixels | undefined> {
  try {
    const width = Math.max(1, (cloned.displayWidth || cloned.codedWidth || 0) | 0);
    const height = Math.max(1, (cloned.displayHeight || cloned.codedHeight || 0) | 0);
    try {
      const buf = new Uint8Array(cloned.allocationSize({ format: 'RGBA' }));
      const layouts = await cloned.copyTo(buf, { format: 'RGBA' });
      const data = unpackStridedRgba(
        buf,
        width,
        height,
        layouts[0]?.offset ?? 0,
        layouts[0]?.stride ?? width * 4,
      );
      return { width, height, data, stamp };
    } catch {
      const fmt = cloned.format;
      if (fmt !== 'RGBA' && fmt !== 'RGBX' && fmt !== 'BGRA' && fmt !== 'BGRX') {
        return undefined;
      }
      const buf = new Uint8Array(cloned.allocationSize());
      const layouts = await cloned.copyTo(buf);
      const data = convertNativePlanesToRgba(
        buf,
        width,
        height,
        layouts[0]?.offset ?? 0,
        layouts[0]?.stride ?? width * 4,
        fmt === 'BGRA' || fmt === 'BGRX',
        fmt === 'RGBX' || fmt === 'BGRX',
      );
      return { width, height, data, stamp };
    }
  } catch {
    return undefined;
  } finally {
    cloned.close();
  }
}

function readHtmlVideoRgbaSync(source: unknown): DecodedVideoPixels | undefined {
  if (source === null || source === undefined || typeof OffscreenCanvas === 'undefined') {
    return undefined;
  }
  const s = source as {
    readonly videoWidth?: number;
    readonly videoHeight?: number;
    readonly currentTime?: number;
  };
  const width = (s.videoWidth ?? 0) | 0;
  const height = (s.videoHeight ?? 0) | 0;
  if (width <= 0 || height <= 0) return undefined;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx === null) return undefined;
    ctx.drawImage(source as CanvasImageSource, 0, 0, width, height);
    const raw = ctx.getImageData(0, 0, width, height).data;
    const stamp =
      (s.currentTime ?? 0) * 1e6 + (raw[0] ?? 0) * 65536 + (raw[1] ?? 0) * 256 + (raw[2] ?? 0);
    return {
      width,
      height,
      data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      stamp,
    };
  } catch {
    return undefined;
  }
}

const EMPTY_CUSTOM_SURFACE_FIELDS: Partial<KernelStandardMaterialInput> = Object.freeze({});
const EMPTY_TEXTURE_PARAM_BINDINGS: readonly CustomTextureParamBinding[] = Object.freeze([]);
const EMPTY_SAMPLER_PARAM_BINDINGS: readonly CustomSamplerParamBinding[] = Object.freeze([]);

function assembleCustomSurfaceMaterialFields(
  customSurface: CustomSurfaceResolution,
  flags: ReturnType<typeof resolveMaterialRenderFlags>,
  isMedium: boolean,
  requiresBackdrop: boolean,
  customBindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
): Partial<KernelStandardMaterialInput> {
  const out: {
    customShaderKey: KernelResourceKey;
    customShadowShaderKey?: KernelResourceKey;
    customDepthPrepassShaderKey?: KernelResourceKey;
    customScreenShadowShaderKey?: KernelResourceKey;
    customDeferredGbufferShaderKey?: KernelResourceKey;
    extraParams: Float32Array;
    skinned?: boolean;
    transparent?: boolean;
    alphaMode?: 'blend';
    noBlending?: boolean;
    depthWrite?: boolean;
    queue?: number;
    customBindings?: readonly KernelStandardMaterialCustomBinding[];
  } = {
    customShaderKey: customSurface.customShaderKey,
    extraParams: customSurface.extraParams,
  };
  if (customSurface.customShadowShaderKey !== undefined) {
    out.customShadowShaderKey = customSurface.customShadowShaderKey;
  }
  if (customSurface.customDepthPrepassShaderKey !== undefined) {
    out.customDepthPrepassShaderKey = customSurface.customDepthPrepassShaderKey;
  }
  if (customSurface.customScreenShadowShaderKey !== undefined) {
    out.customScreenShadowShaderKey = customSurface.customScreenShadowShaderKey;
  }
  if (customSurface.customDeferredGbufferShaderKey !== undefined) {
    out.customDeferredGbufferShaderKey = customSurface.customDeferredGbufferShaderKey;
  }
  if (customSurface.skinned === true) out.skinned = true;
  if (isMedium || requiresBackdrop) {
    out.transparent = true;
    out.alphaMode = 'blend';
    out.noBlending = false;
    if (isMedium) out.depthWrite = true;
    out.queue = Math.max(flags.queue ?? 0, RenderQueue.Transparent + 2);
  } else if (customSurface.preserveAuthoredAlpha === true && !flags.transparent) {
    out.noBlending = true;
  }
  if (customBindings !== undefined) out.customBindings = customBindings;
  return out;
}

export class EcsAssetSync {
  private readonly source: KernelSceneSource;
  private readonly customSurfaceSync = new EcsCustomSurfaceSync();
  private readonly materialVariantsSync = new EcsMaterialVariantsSync();
  private readonly gpuTextureSync: EcsGpuTextureSync | undefined;
  private readonly externalTextureSync: EcsExternalTextureSync | undefined;
  private readonly meshRevisions = new Map<number, number>();
  private readonly meshDefaultMaterials = new Map<number, readonly (AssetHandle | undefined)[]>();
  private readonly meshSubmeshCounts = new Map<number, number>();
  private readonly meshSubmeshMeta = new Map<number, readonly EcsMeshSubmeshMeta[]>();
  private readonly meshSkinnedFlags = new Map<number, boolean>();
  private readonly meshTopologies = new Map<number, KernelPrimitiveTopology>();
  private readonly meshLodChains = new Map<number, MeshLodChainMeta>();
  private readonly meshLocalAabbs = new Map<number, Float32Array>();
  private readonly materialRevisions = new Map<number, number>();
  private readonly lightFunctionMaterials = new Set<number>();
  private readonly noShadowCasterMaterials = new Set<number>();
  private readonly materialBaseInputs = new Map<number, KernelStandardMaterialInput>();
  private readonly extraPassMaterialKeys = new Map<number, readonly KernelResourceKey[]>();
  private readonly extraPassMaterialInputs = new Map<
    number,
    readonly { readonly key: KernelResourceKey; readonly input: KernelStandardMaterialInput }[]
  >();
  private readonly customParamMaterials = new Map<number, KernelResourceKey>();
  private readonly topologyVariants = new Map<string, KernelResourceKey>();
  private readonly replacedMaterialKeys = new Set<number>();
  private readonly spriteMaterials = new Map<number, SpriteMaterialMeta>();
  private readonly spriteRegionVariants = new Map<string, KernelResourceKey>();
  private readonly transmissiveMaterials = new Set<number>();
  private readonly roughTransmissiveMaterials = new Set<number>();
  private readonly transmissionBackMaterials = new Set<number>();
  private readonly preTransmissionTransparentMaterials = new Set<number>();
  private readonly backdropCustomMaterials = new Set<number>();
  private readonly singleLayerMediumMaterials = new Set<number>();
  private readonly mediumSurfaceArtifacts = new Map<number, ActiveMediumSurfaceArtifact>();
  private lastActiveMediumMaterialKey: number | undefined;
  private mediumCustomBindings: readonly KernelStandardMaterialCustomBinding[] | undefined;
  private readonly litMaterials = new Set<number>();
  private readonly stencilMaterialRefs = new Map<number, number>();
  private readonly scrollingMaterials = new Map<number, TextureUvScrollSpec>();
  private readonly samplerRevisions = new Map<number, number>();
  private readonly textureRevisions = new Map<number, number>();
  private readonly decodedKtx2 = new Map<number, DecodedKtx2Entry>();
  private readonly pendingKtx2 = new Set<string>();
  private readonly placeholderEncodedTextures = new Set<number>();
  private readonly videoTextures = new Map<number, TrackedVideoTexture>();
  private unresolvedVideoErrorCount = 0;

  consumeUnresolvedVideoErrorCount(): number {
    const count = this.unresolvedVideoErrorCount;
    this.unresolvedVideoErrorCount = 0;
    return count;
  }
  private currentWorld: World | undefined;
  private readonly canvasTextures = new Map<string, TrackedCanvasTexture>();
  private readonly publishedCanvasFrames = new Map<string, PublishedCanvasFrameInput>();
  private readonly manualMeshKeys = new Set<string>();
  private readonly manualMaterialKeys = new Set<string>();
  private readonly manualTextureKeys = new Set<string>();

  constructor(
    source: KernelSceneSource,
    gpuTextureSync?: EcsGpuTextureSync,
    externalTextureSync?: EcsExternalTextureSync,
  ) {
    this.source = source;
    this.gpuTextureSync = gpuTextureSync;
    this.externalTextureSync = externalTextureSync;
  }

  markManualMesh(key: KernelResourceKey): void {
    this.manualMeshKeys.add(String(key));
  }

  markManualMaterial(key: KernelResourceKey): void {
    this.manualMaterialKeys.add(String(key));
  }

  markManualTexture(key: KernelResourceKey): void {
    this.manualTextureKeys.add(String(key));
  }

  getMeshDefaultMaterials(meshKey: number): readonly (AssetHandle | undefined)[] | undefined {
    return this.meshDefaultMaterials.get(meshKey);
  }

  getMeshSubmeshCount(meshKey: number): number {
    return this.meshSubmeshCounts.get(meshKey) ?? 1;
  }

  getMeshSubmeshMeta(meshKey: number): readonly EcsMeshSubmeshMeta[] | undefined {
    return this.meshSubmeshMeta.get(meshKey);
  }

  isMeshSkinned(meshKey: number): boolean {
    return this.meshSkinnedFlags.get(meshKey) === true;
  }

  getMeshLodChain(meshKey: number): MeshLodChainMeta | undefined {
    return this.meshLodChains.get(meshKey);
  }

  getMeshLocalAabb(meshKey: number): Float32Array | undefined {
    return this.meshLocalAabbs.get(meshKey);
  }

  resolveMeshLodChain(world: World, meshKey: number): MeshLodChainMeta | undefined {
    const chain = this.meshLodChains.get(meshKey);
    if (chain === undefined) return undefined;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return chain;
    for (let i = 0; i < chain.levels.length; i++) {
      const lvl = chain.levels[i] as MeshLodChainLevel;
      if (lvl.meshKey !== undefined) continue;
      const lodHandle = resolveLodMeshHandle(world, registry, lvl.meshRef);
      if (lodHandle !== undefined) {
        this.ensureMesh(world, lodHandle);
        if (this.meshRevisions.has(Number(lodHandle))) {
          lvl.meshKey = Number(lodHandle);
        }
      }
    }
    return chain;
  }

  resolveUv1MeshKey(
    world: World,
    meshHandle: AssetHandle,
    matHandle: AssetHandle | undefined,
  ): KernelResourceKey | undefined {
    if (matHandle === undefined) return undefined;
    const matKey = Number(matHandle);
    if (matKey <= 0) return undefined;
    if (!this.materialRevisions.has(matKey)) {
      this.ensureMaterial(world, matHandle);
    }
    if (!this.uv1Materials.has(matKey)) return undefined;
    const key = Number(meshHandle);
    if (key <= 0) return undefined;
    if (!this.meshRevisions.has(key)) {
      this.ensureMesh(world, meshHandle);
    }
    if (!this.meshHasUv1.has(key)) return undefined;
    const rev = this.meshRevisions.get(key) ?? 0;
    const uv1Key = `uv1:${key}:r${rev}`;
    if (!this.uv1MeshVariants.has(uv1Key)) {
      const registry = getWorldAssetRegistry(world);
      if (registry === undefined) return undefined;
      const meshAsset = readSnapshotAsset<MeshAsset>(registry, meshHandle);
      if (meshAsset?.kind !== 'mesh' || meshAsset.attributes.uv1 === undefined) return undefined;
      const res = this.source.ensureMesh(buildMeshInput(uv1Key, meshAsset, 'uv1'));
      if (!res.ok) return undefined;
      this.uv1MeshVariants.add(uv1Key);
    }
    return uv1Key;
  }

  private readonly uv1MeshVariants = new Set<string>();
  private readonly uv1Materials = new Set<number>();
  private readonly meshHasUv1 = new Set<number>();

  hasTransmissiveMaterials(): boolean {
    return this.transmissiveMaterials.size > 0;
  }

  isTransmissiveMaterial(key: number): boolean {
    return this.transmissiveMaterials.has(key);
  }

  isRoughTransmissiveMaterial(key: number): boolean {
    return this.roughTransmissiveMaterials.has(key);
  }

  isTransmissionBackMaterial(key: number): boolean {
    return this.transmissionBackMaterials.has(key);
  }

  isPreTransmissionTransparentMaterial(key: number): boolean {
    return this.preTransmissionTransparentMaterials.has(key);
  }

  hasUnlitOnlyMaterials(): boolean {
    return this.materialRevisions.size > 0 && this.litMaterials.size === 0;
  }

  getActiveStencilRef(): number | undefined {
    for (const ref of this.stencilMaterialRefs.values()) {
      return ref;
    }
    return undefined;
  }

  isSpriteMaterial(matKey: number): boolean {
    return this.spriteMaterials.has(matKey);
  }

  getSpritePivot(matKey: number): readonly [number, number] | undefined {
    const meta = this.spriteMaterials.get(matKey);
    return meta === undefined ? undefined : [meta.pivotX, meta.pivotY];
  }

  getSpriteNineSliceMeshKey(matKey: number): KernelResourceKey | undefined {
    return this.spriteMaterials.get(matKey)?.nineSliceMeshKey;
  }

  ensureSpriteRegionMaterial(
    baseMatKey: number,
    region: ArrayLike<number>,
  ): KernelResourceKey | undefined {
    const meta = this.spriteMaterials.get(baseMatKey);
    if (meta === undefined || region.length < 4) return undefined;
    const rx = Number(region[0] ?? 0);
    const ry = Number(region[1] ?? 0);
    const rw = Number(region[2] ?? 1);
    const rh = Number(region[3] ?? 1);
    const variantKey = `sprite_reg:${baseMatKey}:r${meta.revision}:${rx.toFixed(6)},${ry.toFixed(6)},${rw.toFixed(6)},${rh.toFixed(6)}`;
    const existing = this.spriteRegionVariants.get(variantKey);
    if (existing !== undefined) return existing;
    const uvTransform = computeSpriteUvTransform([rx, ry, rw, rh], meta.flipX, meta.flipY);
    const res = this.source.ensureMaterial({
      ...meta.baseInput,
      key: variantKey,
      uvTransform,
    });
    if (!res.ok) return undefined;
    this.spriteRegionVariants.set(variantKey, variantKey);
    return variantKey;
  }

  isNonSurfaceMeshTopology(meshKey: number): boolean {
    const topo = this.meshTopologies.get(meshKey);
    return topo === 'line-list' || topo === 'line-strip' || topo === 'point-list';
  }

  ensureTopologyMaterial(baseMatKey: number, meshKey: number): KernelResourceKey | undefined {
    const topo = this.meshTopologies.get(meshKey);
    if (topo !== 'line-list' && topo !== 'line-strip' && topo !== 'point-list') return undefined;
    const baseInput = this.materialBaseInputs.get(baseMatKey);
    if (baseInput === undefined) return undefined;
    const rev = this.materialRevisions.get(baseMatKey) ?? 0;
    const variantKey = `topo:${baseMatKey}:r${rev}:${topo}`;
    const existing = this.topologyVariants.get(variantKey);
    if (existing !== undefined) return existing;
    const res = this.source.ensureMaterial({
      ...baseInput,
      key: variantKey,
      primitiveTopology: topo,
    });
    if (!res.ok) return undefined;
    this.topologyVariants.set(variantKey, variantKey);
    return variantKey;
  }

  consumeReplacedMaterialKeys(): ReadonlySet<number> | undefined {
    if (this.replacedMaterialKeys.size === 0) return undefined;
    const copy = new Set(this.replacedMaterialKeys);
    this.replacedMaterialKeys.clear();
    return copy;
  }

  ensureSyntheticMesh(key: KernelResourceKey, asset: MeshAsset): boolean {
    const meshInput = buildMeshInput(key, asset);
    return this.source.ensureMesh(meshInput).ok;
  }

  replaceSyntheticMesh(key: KernelResourceKey, asset: MeshAsset): boolean {
    this.source.removeMesh(key);
    const meshInput = buildMeshInput(key, asset);
    return this.source.ensureMesh(meshInput).ok;
  }

  removeSyntheticMesh(key: KernelResourceKey): void {
    this.source.removeMesh(key);
  }

  private resolveWorldVideoFrame(handle: AssetHandle): unknown {
    const w = this.currentWorld;
    if (w === undefined) return undefined;
    const clip = handle as AssetHandle<'video'>;
    if (w.hasResource(VIDEO_SOURCE_PROVIDER_KEY)) {
      const direct = w.getResource(VIDEO_SOURCE_PROVIDER_KEY).getSource(0 as never, clip);
      if (direct !== undefined) return direct;
    }
    const raw = (
      w as unknown as {
        readonly resources?: ReadonlyMap<
          { readonly name?: string },
          { getSource?: (e: unknown, c: unknown) => unknown }
        >;
      }
    ).resources;
    if (raw === undefined) return undefined;
    let found: unknown;
    for (const [k, v] of raw) {
      if (k?.name === 'VideoSourceProvider' && typeof v?.getSource === 'function') {
        const candidate = v.getSource(0 as never, clip);
        if (candidate !== undefined) found = candidate;
      }
    }
    return found;
  }

  private scheduleVideoFrameDecode(tracked: TrackedVideoTexture, frame: VideoFrame): void {
    const stamp = frame.timestamp ?? 0;
    if (tracked.uploadedStamp === stamp || tracked.pendingStamp === stamp) return;
    if (tracked.decoded?.stamp === stamp) return;
    let cloned: VideoFrame;
    try {
      cloned = frame.clone();
    } catch {
      return;
    }
    tracked.pendingStamp = stamp;
    void copyVideoFrameRgba(cloned, stamp).then((decoded) => {
      if (tracked.pendingStamp === stamp) tracked.pendingStamp = Number.NaN;
      if (decoded !== undefined) tracked.decoded = decoded;
    });
  }

  private uploadDecodedVideoPixels(
    tracked: TrackedVideoTexture,
    pixels: DecodedVideoPixels,
  ): KernelResourceKey | undefined {
    if (tracked.uploadedStamp === pixels.stamp) return tracked.texKey;
    if (!Number.isNaN(tracked.uploadedStamp) || tracked.hasPlaceholder) {
      this.source.removeTexture(tracked.texKey);
    }
    tracked.version += 1;
    tracked.texKey = `video:${tracked.key}:v${tracked.version}`;
    const res = this.source.ensureTexture({
      key: tracked.texKey,
      width: pixels.width,
      height: pixels.height,
      data: pixels.data,
      format: 'rgba8unorm-srgb',
      srgb: true,
    });
    if (!res.ok) return undefined;
    tracked.uploadedStamp = pixels.stamp;
    tracked.hasPlaceholder = false;
    return tracked.texKey;
  }

  private ensureVideoTexture(key: number, handle: AssetHandle): KernelResourceKey | undefined {
    let tracked = this.videoTextures.get(key);
    if (tracked === undefined) {
      tracked = {
        key,
        handle,
        uploadedStamp: Number.NaN,
        pendingStamp: Number.NaN,
        decoded: undefined,
        hasPlaceholder: false,
        version: 0,
        texKey: `video:${key}:v0`,
        materialKeys: new Set(),
      };
      this.videoTextures.set(key, tracked);
    }
    const source = this.resolveWorldVideoFrame(handle);
    if (
      source === undefined &&
      tracked.decoded === undefined &&
      Number.isNaN(tracked.uploadedStamp)
    ) {
      this.unresolvedVideoErrorCount += 1;
    }
    if (isWebCodecsVideoFrame(source)) {
      this.scheduleVideoFrameDecode(tracked, source);
    } else {
      const syncPixels = readHtmlVideoRgbaSync(source);
      if (syncPixels !== undefined) tracked.decoded = syncPixels;
    }
    if (tracked.decoded !== undefined) {
      return this.uploadDecodedVideoPixels(tracked, tracked.decoded);
    }
    if (!tracked.hasPlaceholder && Number.isNaN(tracked.uploadedStamp)) {
      const res = this.source.ensureTexture({
        key: tracked.texKey,
        width: 1,
        height: 1,
        data: new Uint8Array([255, 255, 255, 255]),
        format: 'rgba8unorm-srgb',
        srgb: true,
      });
      if (res.ok) tracked.hasPlaceholder = true;
    }
    return tracked.hasPlaceholder || !Number.isNaN(tracked.uploadedStamp)
      ? tracked.texKey
      : undefined;
  }

  private ensureEncodedKtx2Texture(
    key: number,
    rev: number,
    asset: TextureAsset,
  ): number | undefined {
    const cached = this.decodedKtx2.get(key);
    if (cached !== undefined && cached.rev === rev) {
      this.source.removeTexture(key);
      const res = this.source.ensureTexture({
        key,
        width: cached.width,
        height: cached.height,
        data: cached.data,
        format: asset.colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
        srgb: asset.colorSpace === 'srgb',
      });
      if (res.ok) {
        this.textureRevisions.set(key, rev);
        this.placeholderEncodedTextures.delete(key);
        return key;
      }
      return undefined;
    }
    this.placeholderEncodedTextures.add(key);
    const jobKey = `${key}:${rev}`;
    if (!this.pendingKtx2.has(jobKey)) {
      this.pendingKtx2.add(jobKey);
      const bytes = asset.data.slice();
      void (async () => {
        try {
          const parsed = parseKtx2(bytes);
          const decoded = parsed.ok
            ? await transcodeKtx2(parsed.value, 'rgba8unorm')
            : await transcodeBasis(bytes, 'rgba8unorm');
          const mip0 = decoded.ok ? decoded.value.mips[0] : undefined;
          if (mip0 !== undefined) {
            this.decodedKtx2.set(key, {
              rev,
              width: mip0.width,
              height: mip0.height,
              data: new Uint8Array(mip0.data),
            });
            this.textureRevisions.delete(key);
            for (const matKey of this.materialRevisions.keys()) {
              this.materialRevisions.set(matKey, -1);
            }
          }
        } finally {
          this.pendingKtx2.delete(jobKey);
        }
      })();
    }
    if (!this.textureRevisions.has(key)) {
      this.source.ensureTexture({
        key,
        width: 1,
        height: 1,
        data: new Uint8Array([255, 255, 255, 255]),
        format: 'rgba8unorm-srgb',
        srgb: true,
      });
    }
    return key;
  }

  private refreshVideoTextures(world: World): void {
    for (const tracked of this.videoTextures.values()) {
      const prev = tracked.uploadedStamp;
      this.ensureVideoTexture(tracked.key, tracked.handle);
      if (tracked.uploadedStamp !== prev) {
        for (const matKey of tracked.materialKeys) {
          this.invalidateTrackedMaterial(world, matKey);
        }
      }
    }
  }

  /**
   * Pack a mesh asset into the kernel's 12-float layout without uploading it.
   * Returns undefined for skinned or vertex-colored meshes, whose layout differs.
   */
  packStaticMeshVertices(asset: MeshAsset): Float32Array | undefined {
    const built = buildKernelVerticesFromMeshAsset(asset);
    return built.skinned || built.hasVertexColors ? undefined : built.vertices;
  }

  /** Create or replace a per-entity mesh that shares `asset`'s indices and submeshes but owns `vertices`. */
  replaceDynamicMesh(
    key: KernelResourceKey,
    asset: MeshAsset,
    vertices: Float32Array,
    bounds: ArrayLike<number>,
  ): boolean {
    this.source.removeMesh(key);
    const input = buildMeshInput(key, asset);
    return this.source.ensureMesh({
      ...input,
      vertices,
      skinned: undefined,
      splitVertexData: undefined,
      vertexStreams: undefined,
      boundsMin: [bounds[0] ?? -1, bounds[1] ?? -1, bounds[2] ?? -1],
      boundsMax: [bounds[3] ?? 1, bounds[4] ?? 1, bounds[5] ?? 1],
    }).ok;
  }

  /** Rewrite a dynamic mesh's vertices in place. False when the mesh is missing or the backend rejects it. */
  updateDynamicMeshVertices(
    key: KernelResourceKey,
    vertices: Float32Array,
    bounds: ArrayLike<number>,
  ): boolean {
    const res = this.source.updateMeshVertices(key, vertices, {
      boundsMin: [bounds[0] ?? -1, bounds[1] ?? -1, bounds[2] ?? -1],
      boundsMax: [bounds[3] ?? 1, bounds[4] ?? 1, bounds[5] ?? 1],
    });
    return res.ok && res.value;
  }

  ensureTextureHandle(world: World, handle: AssetHandle): KernelResourceKey | undefined {
    this.currentWorld = world;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return undefined;
    return this.ensureTexture(registry, handle);
  }

  ensureMesh(world: World, handle: AssetHandle): boolean {
    const key = Number(handle);
    if (key <= 0) return false;
    // Preserve caller-supplied manual overrides registered via `host.registerMesh`.
    if (this.manualMeshKeys.has(String(key))) return false;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return false;
    const prevRev = this.meshRevisions.get(key);
    const revRes = registry.revision(handle);
    if (!revRes.ok) {
      if (prevRev === undefined) this.meshRevisions.set(key, -1);
      return false;
    }
    const rev = revRes.value;
    if (prevRev === rev) return false;

    const asset = readSnapshotAsset<MeshAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'mesh') {
      if (prevRev === undefined) this.meshRevisions.set(key, -1);
      return false;
    }
    if (prevRev !== undefined && prevRev >= 0) {
      // `KernelStandardSceneRenderer.ensureMesh` returns early on existing keys;
      // remove the stale GPU mesh first so `AssetRegistry.replace()` uploads new geometry.
      this.source.removeMesh(key);
    }
    const meshInput = buildMeshInput(key, asset);
    const res = this.source.ensureMesh(meshInput);
    if (res.ok) {
      this.meshRevisions.set(key, rev);
      this.meshDefaultMaterials.set(key, extractMeshDefaultMaterials(asset));
      this.meshSubmeshCounts.set(key, Math.max(1, asset.submeshes?.length ?? 1));
      const indexed = asset.indices !== undefined && asset.indices.length > 0;
      const subMeta: EcsMeshSubmeshMeta[] =
        asset.submeshes !== undefined && asset.submeshes.length > 0
          ? asset.submeshes.map((sub, i) => ({
              indexed,
              firstElement: sub.indexOffset,
              elementCount: indexed ? sub.indexCount : sub.vertexCount,
              materialSlot: sub.materialSlot ?? i,
            }))
          : [
              {
                indexed,
                firstElement: 0,
                elementCount: indexed
                  ? (asset.indices?.length ?? 0)
                  : Math.floor((meshInput.vertices.length ?? 0) / (meshInput.skinned ? 14 : 12)),
                materialSlot: 0,
              },
            ];
      this.meshSubmeshMeta.set(key, subMeta);
      this.meshSkinnedFlags.set(key, meshInput.skinned === true);
      if (asset.attributes.uv1 !== undefined) this.meshHasUv1.add(key);
      else this.meshHasUv1.delete(key);
      if (meshInput.topology !== undefined) this.meshTopologies.set(key, meshInput.topology);
      else this.meshTopologies.delete(key);
      this.meshLocalAabbs.set(
        key,
        computeLocalAabb(asset, meshInput.vertices, meshInput.skinned === true),
      );
      this.syncMeshLodChain(world, registry, key, asset, meshInput);
      return prevRev !== undefined;
    }
    return false;
  }

  private syncMeshLodChain(
    world: World,
    registry: AssetRegistryLike,
    key: number,
    asset: MeshAsset,
    meshInput: KernelStandardMeshInput,
  ): void {
    const lods = asset.lods;
    if (lods === undefined || lods.length === 0) {
      this.meshLodChains.delete(key);
      return;
    }
    const levels: MeshLodChainLevel[] = [];
    for (let i = 0; i < lods.length; i++) {
      const lod = lods[i];
      if (lod === undefined) continue;
      const lodHandle = resolveLodMeshHandle(world, registry, lod.mesh);
      let lodKey: number | undefined;
      if (lodHandle !== undefined && Number(lodHandle) !== key) {
        this.ensureMesh(world, lodHandle);
        if (this.meshRevisions.has(Number(lodHandle))) {
          lodKey = Number(lodHandle);
        }
      }
      levels.push({ screenSize: lod.screenSize, meshRef: lod.mesh, meshKey: lodKey });
    }
    this.meshLodChains.set(key, {
      localAabb: computeLocalAabb(asset, meshInput.vertices, meshInput.skinned === true),
      hysteresis: asset.lodHysteresis ?? 0.08,
      levels,
    });
  }

  private uploadStaticTextureAsset(
    key: number,
    rev: number,
    prevRev: number | undefined,
    asset: TextureAsset,
  ): number | undefined {
    if (asset.encoding !== undefined) {
      return this.ensureEncodedKtx2Texture(key, rev, asset);
    }
    const meta = resolveTextureShape(asset);
    if (meta === undefined) return undefined;
    let data = asset.data;
    let format = asset.format;
    // WebGPU forbids BGRA8 formats on 3D textures. Convert once per accepted asset
    // revision into an owned RGBA8 buffer (ensureTexture may retain it for recovery)
    // without mutating the source asset bytes.
    if (meta.is3d && (format === 'bgra8unorm' || format === 'bgra8unorm-srgb')) {
      if (data.byteLength % 4 !== 0) return undefined;
      data = swizzleBgra8ToRgba8(data);
      format = format === 'bgra8unorm-srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
    }
    if (prevRev !== undefined) {
      this.source.removeTexture(key);
    }
    const res = this.source.ensureTexture({
      key,
      width: meta.width,
      height: meta.height,
      data,
      format,
      srgb: asset.colorSpace === 'srgb',
      ...(meta.is3d ? { dimension: '3d' as const } : {}),
      ...(meta.layerCount === undefined ? {} : { arrayLayerCount: meta.layerCount }),
      ...(meta.isCube ? { textureBindingViewDimension: 'cube' as const } : {}),
      ...(!meta.is3d && asset.mips.kind === 'packed'
        ? { mipLevelCount: asset.mips.levelCount }
        : {}),
      ...(!meta.is3d && asset.mips.kind === 'generate' ? { generateMips: true } : {}),
    });
    if (res.ok) {
      this.textureRevisions.set(key, rev);
      return key;
    }
    return undefined;
  }

  ensureTexture(registry: AssetRegistryLike, handle: AssetHandle): KernelResourceKey | undefined {
    const key = Number(handle);
    if (key <= 0) return undefined;
    if (this.manualTextureKeys.has(String(key))) return key;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const rev = revRes.value;
    const prevRev = this.textureRevisions.get(key);
    if (prevRev === rev) return key;

    const asset = readSnapshotAsset<TextureAsset | GpuTextureAsset>(registry, handle);
    if (asset === undefined) return undefined;
    if (asset.kind === 'gpu-texture') {
      return this.gpuTextureSync?.ensureGeneratedTexture(registry, handle, asset);
    }
    if ((asset as { readonly kind?: string }).kind === 'video') {
      return this.ensureVideoTexture(key, handle);
    }
    if (asset.kind !== 'texture') return undefined;
    return this.uploadStaticTextureAsset(key, rev, prevRev, asset);
  }

  syncPublishedCanvasFrames(frames: readonly PublishedCanvasFrameInput[] | undefined): void {
    if (frames === undefined || frames.length === 0) return;
    for (const row of frames) {
      const prev = this.publishedCanvasFrames.get(row.id);
      if (row.disposed) {
        if (prev?.frame !== undefined && prev.frame !== row.frame) prev.frame.close();
        this.publishedCanvasFrames.set(row.id, {
          id: row.id,
          flipY: row.flipY,
          version: row.version,
          disposed: true,
        });
        const tracked = this.canvasTextures.get(row.id);
        if (tracked !== undefined) {
          if (tracked.key.length > 0) this.source.removeTexture(tracked.key);
          tracked.key = '';
          tracked.version = -1;
          this.canvasTextures.delete(row.id);
        }
        continue;
      }
      if (row.frame !== undefined) {
        if (prev?.frame !== undefined && prev.frame !== row.frame) prev.frame.close();
        this.publishedCanvasFrames.set(row.id, row);
      } else if (prev !== undefined) {
        this.publishedCanvasFrames.set(row.id, {
          ...prev,
          flipY: row.flipY,
          version: row.version,
          disposed: false,
        });
      } else {
        this.publishedCanvasFrames.set(row.id, row);
      }
    }
  }

  private uploadCanvasSource(
    tracked: TrackedCanvasTexture,
    externalSource: unknown,
    width: number,
    height: number,
    flipY: boolean,
    version: number,
    cpuFallbackCanvas?: HTMLCanvasElement | OffscreenCanvas,
  ): { readonly key: KernelResourceKey; readonly recreated: boolean } | undefined {
    const texKey = `canvas:${tracked.sourceKey}`;
    const isBrowserImageSource =
      externalSource !== undefined &&
      externalSource !== null &&
      ((typeof HTMLCanvasElement !== 'undefined' && externalSource instanceof HTMLCanvasElement) ||
        (typeof OffscreenCanvas !== 'undefined' && externalSource instanceof OffscreenCanvas) ||
        (typeof VideoFrame !== 'undefined' && externalSource instanceof VideoFrame) ||
        (typeof ImageBitmap !== 'undefined' && externalSource instanceof ImageBitmap));
    if (isBrowserImageSource && this.source.ensureExternalImageTexture !== undefined) {
      const res = this.source.ensureExternalImageTexture({
        key: texKey,
        source: externalSource,
        width,
        height,
        format: 'rgba8unorm-srgb',
        flipY,
        premultipliedAlpha: false,
        label: 'dynamic-texture',
      });
      if (res.ok) {
        tracked.key = texKey;
        tracked.version = version;
        tracked.width = width;
        tracked.height = height;
        return { key: texKey, recreated: res.value.recreated };
      }
    }
    if (cpuFallbackCanvas === undefined) return undefined;
    const pixels = readCanvasPixelsRgba(cpuFallbackCanvas, flipY);
    if (pixels === undefined) return undefined;
    if (tracked.key.length > 0) this.source.removeTexture(tracked.key);
    const nextKey = `${texKey}:v${version}`;
    const res = this.source.ensureTexture({
      key: nextKey,
      width: pixels.width,
      height: pixels.height,
      data: pixels.data,
      format: 'rgba8unorm-srgb',
      srgb: true,
    });
    if (!res.ok) return undefined;
    tracked.key = nextKey;
    tracked.version = version;
    tracked.width = pixels.width;
    tracked.height = pixels.height;
    return { key: nextKey, recreated: true };
  }

  private ensureCanvasTexture(
    canvasSource: CanvasTextureSource,
    materialKey: number,
  ): KernelResourceKey | undefined {
    const sourceKey = renderTextureSourceKey(canvasSource);
    const pub = this.publishedCanvasFrames.get(sourceKey);
    if (pub !== undefined) {
      if (pub.disposed) return undefined;
      let tracked = this.canvasTextures.get(sourceKey);
      if (tracked === undefined) {
        tracked = {
          key: '',
          source: canvasSource,
          sourceKey,
          version: -1,
          width: 0,
          height: 0,
          publishedMode: true,
          materialKeys: new Set(),
        };
        this.canvasTextures.set(sourceKey, tracked);
      }
      tracked.materialKeys.add(materialKey);
      if (tracked.version === pub.version && tracked.key.length > 0) return tracked.key;
      const frame = pub.frame;
      if (frame === undefined) return tracked.key.length > 0 ? tracked.key : undefined;
      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      if (!(w > 0 && h > 0)) return undefined;
      const uploaded = this.uploadCanvasSource(tracked, frame, w, h, pub.flipY, pub.version);
      return uploaded?.key;
    }
    const state = canvasTextureState(canvasSource);
    if (state === undefined) return undefined;
    let tracked = this.canvasTextures.get(sourceKey);
    if (tracked === undefined) {
      tracked = {
        key: '',
        source: canvasSource,
        sourceKey,
        version: -1,
        width: 0,
        height: 0,
        publishedMode: false,
        materialKeys: new Set(),
      };
      const onAbort = () => {
        if (tracked !== undefined && tracked.key.length > 0) {
          this.source.removeTexture(tracked.key);
          tracked.key = '';
        }
        this.canvasTextures.delete(sourceKey);
      };
      state.lifetime.signal.addEventListener('abort', onAbort, { once: true });
      tracked.cleanupAbort = () => state.lifetime.signal.removeEventListener('abort', onAbort);
      this.canvasTextures.set(sourceKey, tracked);
    }
    tracked.materialKeys.add(materialKey);
    if (tracked.version === state.version && tracked.key.length > 0) return tracked.key;
    const extSrc = state.snapshot?.frame ?? state.canvas;
    const w = state.snapshot?.width ?? state.canvas.width;
    const h = state.snapshot?.height ?? state.canvas.height;
    if (!(w > 0 && h > 0)) return undefined;
    const uploaded = this.uploadCanvasSource(
      tracked,
      extSrc,
      w,
      h,
      state.flipY,
      state.version,
      state.canvas,
    );
    return uploaded?.key;
  }

  private renderTargetTextureResolver:
    | ((target: object) => KernelResourceKey | undefined)
    | undefined;
  private fallbackShaderRegistry: ShaderSourceProviderLike | undefined;

  setRenderTargetTextureResolver(
    resolver: ((target: object) => KernelResourceKey | undefined) | undefined,
  ): void {
    this.renderTargetTextureResolver = resolver;
  }

  setFallbackShaderRegistry(registry: ShaderSourceProviderLike | undefined): void {
    this.fallbackShaderRegistry = registry;
  }

  resolveMaterialTexture(
    registry: AssetRegistryLike,
    val: MaterialValue | null | undefined,
    materialKey: number,
  ): KernelResourceKey | undefined {
    const h = extractTextureHandle(val);
    if (h !== undefined) {
      const tk = this.ensureTexture(registry, h);
      this.videoTextures.get(Number(h))?.materialKeys.add(materialKey);
      return tk;
    }
    if (val !== null && val !== undefined && typeof val === 'object' && 'source' in val) {
      const src = (val as { readonly source?: unknown }).source;
      const rtBinding = resolveRenderTargetMaterialSource(src as never);
      if (rtBinding !== undefined && this.renderTargetTextureResolver !== undefined) {
        return this.renderTargetTextureResolver(rtBinding.target);
      }
    }
    const canvasSource = extractCanvasTextureSource(val);
    if (canvasSource !== undefined) return this.ensureCanvasTexture(canvasSource, materialKey);
    const extSource = extractExternalTextureSource(val);
    return extSource === undefined
      ? undefined
      : this.externalTextureSync?.ensureOrdinaryTexture(extSource, materialKey);
  }

  private recordMaterialStencil(key: number, asset: MaterialAsset): boolean {
    const stencilMeta = extractMaterialStencilMeta(asset);
    if (stencilMeta !== undefined) {
      this.stencilMaterialRefs.set(key, stencilMeta.stencilRef);
      return stencilMeta.isTestOverlay;
    }
    this.stencilMaterialRefs.delete(key);
    return false;
  }

  private ensureSamplerHandle(
    registry: AssetRegistryLike,
    handle: AssetHandle,
  ): KernelResourceKey | undefined {
    const key = Number(handle);
    if (key <= 0) return undefined;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const rev = revRes.value;
    const samplerKey = `sampler:${key}`;
    const prevRev = this.samplerRevisions.get(key);
    if (prevRev === rev) return samplerKey;
    const asset = readSnapshotAsset<SamplerAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'sampler') return undefined;
    if (prevRev !== undefined) this.source.removeSampler(samplerKey);
    const desc: KernelSamplerDesc = {
      ...(asset.magFilter === undefined ? {} : { magFilter: asset.magFilter }),
      ...(asset.minFilter === undefined ? {} : { minFilter: asset.minFilter }),
      ...(asset.mipmapFilter === undefined ? {} : { mipmapFilter: asset.mipmapFilter }),
      ...(asset.addressModeU === undefined ? {} : { addressModeU: asset.addressModeU }),
      ...(asset.addressModeV === undefined ? {} : { addressModeV: asset.addressModeV }),
      ...(asset.addressModeW === undefined ? {} : { addressModeW: asset.addressModeW }),
      ...(asset.compare === undefined ? {} : { compare: asset.compare }),
      ...(asset.maxAnisotropy === undefined ? {} : { maxAnisotropy: asset.maxAnisotropy }),
    };
    const res = this.source.ensureSampler(samplerKey, desc);
    if (!res.ok) return undefined;
    this.samplerRevisions.set(key, rev);
    return samplerKey;
  }

  private resolveMaterialSampler(
    registry: AssetRegistryLike,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): KernelResourceKey | undefined {
    const h =
      extractSamplerHandle(values.baseColorTexture) ??
      extractSamplerHandle(values.texture) ??
      extractSamplerHandle(values.displacementTexture) ??
      extractSamplerHandle(values.normalTexture) ??
      extractSamplerHandle(values.bumpTexture) ??
      extractSamplerHandle(values.metallicRoughnessTexture) ??
      extractSamplerHandle(values.occlusionTexture);
    return h === undefined ? undefined : this.ensureSamplerHandle(registry, h);
  }

  private resolveCustomSurfaceBindings(
    key: number,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    registry: AssetRegistryLike,
    customSurface: CustomSurfaceResolution,
    isMedium: boolean,
  ): readonly KernelStandardMaterialCustomBinding[] | undefined {
    let bindings: KernelStandardMaterialCustomBinding[] | undefined;
    for (const p of customSurface.customTextureParams ?? EMPTY_TEXTURE_PARAM_BINDINGS) {
      const texKey = this.resolveMaterialTexture(registry, values[p.name], key);
      const entry: {
        binding: number;
        kind: 'texture';
        textureKey?: KernelResourceKey;
        cubeView?: boolean;
      } = { binding: p.binding, kind: 'texture' };
      if (texKey !== undefined) entry.textureKey = texKey;
      if (p.cubeView === true) entry.cubeView = true;
      bindings ??= [];
      bindings.push(entry);
    }
    for (const p of customSurface.customSamplerParams ?? EMPTY_SAMPLER_PARAM_BINDINGS) {
      const smpHandle = extractSamplerHandle(values[p.name]);
      const entry: {
        binding: number;
        kind: 'sampler';
        samplerKey?: KernelResourceKey;
      } = { binding: p.binding, kind: 'sampler' };
      if (smpHandle !== undefined) {
        const smpKey = this.ensureSamplerHandle(registry, smpHandle);
        if (smpKey !== undefined) entry.samplerKey = smpKey;
      }
      bindings ??= [];
      bindings.push(entry);
    }
    if (
      isMedium &&
      this.mediumCustomBindings !== undefined &&
      this.mediumCustomBindings.length > 0
    ) {
      if (bindings === undefined) return this.mediumCustomBindings;
      for (const b of this.mediumCustomBindings) bindings.push(b);
    }
    return bindings;
  }

  private resolveCustomSurfaceExtraFields(
    key: number,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    flags: ReturnType<typeof resolveMaterialRenderFlags>,
    asset: MaterialAsset,
    registry: AssetRegistryLike,
    elapsedSeconds: number,
    passIndex = 0,
  ): Partial<KernelStandardMaterialInput> {
    const proj = resolveMaterialProjection(registry, key, asset);
    const cookedArtifactKey = resolvePassCookedArtifactKey(registry, key, asset, passIndex);
    const templateSources = proj?.sourceTemplate?.sources;
    const customSurface =
      (passIndex === 0
        ? this.materialVariantsSync.resolve(this.source, asset, flags.unlit)
        : undefined) ??
      this.customSurfaceSync.resolvePass(
        this.source,
        asset,
        passIndex,
        registry.shaderRegistry,
        this.fallbackShaderRegistry,
        cookedArtifactKey,
        elapsedSeconds,
        templateSources,
        values,
      );
    if (customSurface === undefined) {
      this.backdropCustomMaterials.delete(key);
      this.singleLayerMediumMaterials.delete(key);
      this.mediumSurfaceArtifacts.delete(key);
      return EMPTY_CUSTOM_SURFACE_FIELDS;
    }
    const requiresBackdrop = customSurface.requiresSceneBackdrop === true;
    if (requiresBackdrop) this.backdropCustomMaterials.add(key);
    else this.backdropCustomMaterials.delete(key);
    const isMedium = customSurface.isSingleLayerMedium === true;
    if (isMedium) this.singleLayerMediumMaterials.add(key);
    else {
      this.singleLayerMediumMaterials.delete(key);
      this.mediumSurfaceArtifacts.delete(key);
    }

    if (customSurface.compiledWgsl !== undefined && proj?.specializationKey !== undefined) {
      const artifact = this.registerCompiledSurfaceArtifact(
        registry,
        customSurface.compiledWgsl,
        proj.specializationKey,
        customSurface.surfaceModule ?? asset.surface?.module ?? 'surface',
        isMedium,
      );
      if (isMedium && artifact !== undefined) {
        this.mediumSurfaceArtifacts.set(key, artifact);
        this.lastActiveMediumMaterialKey = key;
      }
    }

    const customBindings = this.resolveCustomSurfaceBindings(
      key,
      values,
      registry,
      customSurface,
      isMedium,
    );
    return assembleCustomSurfaceMaterialFields(
      customSurface,
      flags,
      isMedium,
      requiresBackdrop,
      customBindings,
    );
  }

  private buildMaterialExtraFields(
    key: number,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    flags: ReturnType<typeof resolveMaterialRenderFlags>,
    asset: MaterialAsset,
    registry: AssetRegistryLike,
    elapsedSeconds: number,
    passIndex = 0,
  ): Partial<KernelStandardMaterialInput> {
    const { normalScale, normalScaleY } = extractNormalScalePair(values.normalScale);
    const primaryTex = primaryUvTextureCandidate(values);
    const scrollSpec = extractTextureUvScrollSpec(primaryTex);
    if (passIndex === 0) {
      if (scrollSpec !== undefined) this.scrollingMaterials.set(key, scrollSpec);
      else this.scrollingMaterials.delete(key);
    }
    const uvTransform =
      scrollSpec !== undefined
        ? computeScrolledUvTransform(scrollSpec, elapsedSeconds)
        : extractTextureUvTransform(primaryTex);
    const samplerKey = this.resolveMaterialSampler(registry, values);
    return {
      normalScale,
      ...(flags.additive ? { additive: true } : {}),
      ...(normalScaleY === undefined ? {} : { normalScaleY }),
      ...(uvTransform === undefined ? {} : { uvTransform }),
      ...(samplerKey === undefined ? {} : { samplerKey }),
      ...this.resolveCustomSurfaceExtraFields(
        key,
        values,
        flags,
        asset,
        registry,
        elapsedSeconds,
        passIndex,
      ),
    };
  }

  private resolveExternalSlotOverride(
    asset: MaterialAsset,
    materialKey: number,
  ): Partial<KernelStandardMaterialInput> | undefined {
    if (this.externalTextureSync === undefined) return undefined;
    const extSource = findExternalTextureParamSource(asset);
    if (extSource === undefined) return undefined;
    if (this.externalTextureSync.externalSlotSamplesCopy(extSource)) {
      return {
        unlit: true,
        doubleSided: true,
        cullMode: 'none',
        fog: false,
        baseColorTextureKey: this.externalTextureSync.ensureOrdinaryTexture(extSource, materialKey),
      };
    }
    const binding = this.externalTextureSync.ensureExternalSlotBinding(extSource);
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

  private classifyMaterialAlphaState(
    asset: MaterialAsset,
    alphaModeNum: number,
    alphaCutoffVal: number,
    flagsTransparent: boolean,
    isStencilOverlay: boolean,
    baseAlpha: number,
  ): {
    readonly transparent: boolean;
    readonly alphaMode: 'opaque' | 'mask' | 'blend';
    readonly alphaCutoff: number | undefined;
    readonly premultipliedAlpha: boolean;
    readonly preserveAuthoredAlpha: boolean;
  } {
    const hasExplicitPasses =
      'passes' in asset && Array.isArray(asset.passes) && asset.passes.length > 0;
    // Authoritative MaterialAsset.values.alphaMode encoding (`packages/render/src/materials.ts:514`):
    //   0 = 'preserve' (keep coverage alpha, straight RGB)
    //   1 = 'opaque' (force output alpha = 1.0, straight RGB)
    //   2 = 'premultiplied' (keep coverage alpha, premultiply output RGB by alpha)
    // Alpha masking is controlled solely by `alphaCutoff > 0`.
    const isMasked = alphaCutoffVal > 0;
    const premultipliedAlpha = alphaModeNum === 2;
    const transparent =
      flagsTransparent || (!hasExplicitPasses && baseAlpha < 0.999) || isStencilOverlay;
    return {
      transparent,
      alphaMode: isMasked ? 'mask' : transparent ? 'blend' : 'opaque',
      alphaCutoff: isMasked ? alphaCutoffVal : undefined,
      premultipliedAlpha,
      preserveAuthoredAlpha:
        alphaModeNum !== 1 && !transparent && !isMasked && hasExplicitPasses && baseAlpha < 0.999,
    };
  }

  private isTransmissionBackPass(
    asset: MaterialAsset,
    passIndex: number,
    transmissive: boolean,
  ): boolean {
    if (!transmissive) return false;
    const passTagLightMode = (
      ('passes' in asset && Array.isArray(asset.passes)
        ? asset.passes[passIndex]?.renderState?.tags
        : undefined) as Readonly<Record<string, unknown>> | undefined
    )?.LightMode;
    return passTagLightMode === 'TransmissionBack';
  }

  private sampleMaterialScalarMap(
    registry: AssetRegistryLike,
    val: MaterialValue | null | undefined,
    channel: number,
  ): number | undefined {
    if (val === null || val === undefined || typeof val !== 'object' || !('texture' in val)) {
      return undefined;
    }
    const texHandle = (val as { readonly texture?: unknown }).texture;
    if (texHandle === undefined || texHandle === null) return undefined;
    const texAsset = readSnapshotAsset<Record<string, unknown>>(registry, texHandle as AssetHandle);
    if (texAsset === undefined || texAsset.kind !== 'texture') {
      return undefined;
    }
    const data = texAsset.data;
    if (data instanceof Uint8Array && data.length > channel) {
      return (data[channel] ?? 255) / 255;
    }
    return undefined;
  }

  private buildMaterialBlendAndQueueFields(
    flags: ReturnType<typeof resolveMaterialRenderFlags>,
    alphaState: ReturnType<EcsAssetSync['classifyMaterialAlphaState']>,
    transmissive: boolean,
    isTransmissionBackPass: boolean,
    isStencilOverlay: boolean,
  ) {
    const transmissiveQueue = isTransmissionBackPass
      ? RenderQueue.Transparent + 1
      : RenderQueue.Transparent + 2;
    return {
      ...(alphaState.preserveAuthoredAlpha ||
      (transmissive && !alphaState.transparent) ||
      (isStencilOverlay && !flags.transparent)
        ? { noBlending: true }
        : {}),
      ...(transmissive
        ? { queue: Math.max(flags.queue ?? 0, transmissiveQueue) }
        : isStencilOverlay
          ? { queue: Math.max(flags.queue ?? 0, RenderQueue.Transparent) }
          : {}),
      transparent: alphaState.transparent || transmissive,
      alphaMode: alphaState.alphaMode,
      alphaCutoff: alphaState.alphaCutoff,
      ...(alphaState.premultipliedAlpha || flags.premultiplied ? { premultipliedAlpha: true } : {}),
      ...(flags.premultiplied && !flags.additive ? { blendMode: 'premultiplied' as const } : {}),
    };
  }

  private resolveMaterialDetailTextureFields(
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    resolveTex: (val: MaterialValue | null | undefined) => KernelResourceKey | undefined,
  ) {
    const normalKey = resolveTex(values.normalTexture);
    const bumpKey = normalKey === undefined ? resolveTex(values.bumpTexture) : undefined;
    const bumpScale = bumpKey !== undefined ? extractScalar(values.bumpScale, 1) : undefined;
    const alphaKey = resolveTex(values.alphaTexture);
    const usesVertexDispBinding =
      extractScalar(values.displacementMode, 0) === 0 && values.displacementTexture !== undefined;
    const rawOccKey = resolveTex(
      values.occlusionTexture ??
        (usesVertexDispBinding ? undefined : values.displacementTexture) ??
        values.heightTexture ??
        values.diffuseTransmissionTexture,
    );
    const useAlphaOnOcc = alphaKey !== undefined && rawOccKey === undefined;
    return {
      normalTextureKey: normalKey ?? bumpKey,
      ...(bumpKey !== undefined ? { hasBumpMap: true, bumpScale } : {}),
      occlusionTextureKey: rawOccKey ?? (useAlphaOnOcc ? alphaKey : undefined),
      ...(useAlphaOnOcc
        ? {
            hasAlphaTexture: true,
            alphaTextureChannel: Math.max(
              0,
              Math.min(3, Math.round(extractScalar(values.alphaChannel, 3))),
            ),
          }
        : {}),
    };
  }

  private buildMaterialInput(
    key: number,
    asset: MaterialAsset,
    registry: AssetRegistryLike,
    elapsedSeconds: number,
    passIndex = 0,
    resourceKey: KernelResourceKey = key,
  ): KernelStandardMaterialInput {
    const values = normalizeMaterialValuesToLinear(asset);
    const flags = resolveMaterialRenderFlags(asset, passIndex);
    const alphaModeNum = extractScalar(values.alphaMode, 0);
    const rawBaseColor = extractColor4(values.baseColor, [1, 1, 1, 1]);
    const baseColor = unpremultiplyBaseColor(
      rawBaseColor,
      flags.premultiplied && alphaModeNum !== 2,
    );
    const emissiveRaw = extractColor3(values.emissive, [0, 0, 0]);
    const emissiveGain = extractScalar(values.emissiveIntensity, 1);
    const alphaCutoffVal = extractScalar(values.alphaCutoff, 0);
    const resolveTex = (val: MaterialValue | null | undefined): KernelResourceKey | undefined =>
      this.resolveMaterialTexture(registry, val, key);
    const isStencilOverlay = passIndex === 0 ? this.recordMaterialStencil(key, asset) : false;
    const alphaState = this.classifyMaterialAlphaState(
      asset,
      alphaModeNum,
      alphaCutoffVal,
      flags.transparent,
      isStencilOverlay,
      baseColor[3],
    );
    const mrVal =
      values.metallicRoughnessTexture ?? values.roughnessTexture ?? values.metallicTexture;
    const physical = extractPhysicalMaterialFields(values);
    const transmissive = (physical.transmission ?? 0) > 0;
    const isTransmissionBackPass = this.isTransmissionBackPass(asset, passIndex, transmissive);
    const transmissionTextureScale = transmissive
      ? this.sampleMaterialScalarMap(registry, values.transmissionTexture, 0)
      : undefined;
    const thicknessTextureScale = transmissive
      ? this.sampleMaterialScalarMap(registry, values.thicknessTexture, 1)
      : undefined;
    const extraState =
      (passIndex === 0 ? this.resolveExternalSlotOverride(asset, key) : undefined) ??
      this.buildMaterialExtraFields(key, values, flags, asset, registry, elapsedSeconds, passIndex);
    return {
      key: resourceKey,
      baseColor,
      metallic: extractScalar(values.metallic, 0),
      roughness: extractScalar(values.roughness, 0.5),
      emissive: [
        emissiveRaw[0] * emissiveGain,
        emissiveRaw[1] * emissiveGain,
        emissiveRaw[2] * emissiveGain,
      ],
      occlusionStrength: extractScalar(values.occlusionStrength, 1),
      ...buildMaterialRenderStateFields(flags),
      ...(this.stencilMaterialRefs.has(key)
        ? { stencilRef: this.stencilMaterialRefs.get(key) }
        : {}),
      ...this.buildMaterialBlendAndQueueFields(
        flags,
        alphaState,
        transmissive,
        isTransmissionBackPass,
        isStencilOverlay,
      ),
      flatShading: extractScalar(values.flatShading, 0) > 0.5,
      ...extractMaterialClippingFields(values),
      ...extraState,
      ...physical,
      ...(transmissionTextureScale === undefined ? {} : { transmissionTextureScale }),
      ...(thicknessTextureScale === undefined ? {} : { thicknessTextureScale }),
      baseColorTextureKey: extraState.baseColorTextureKey ?? resolveTex(values.baseColorTexture),
      ...this.resolveMaterialDetailTextureFields(values, resolveTex),
      metallicRoughnessTextureKey: resolveTex(mrVal),
      emissiveTextureKey: resolveTex(values.emissiveTexture),
    };
  }

  private prepareSpriteNineSliceAndTileMetrics(
    key: number,
    rev: number,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    pivotAndSize: readonly [number, number, number, number],
    registry: AssetRegistryLike,
  ): KernelResourceKey | undefined {
    const slicesAndMode = extractSpriteSlicesAndMode(values);
    const isTileSprite =
      (slicesAndMode !== undefined && slicesAndMode[3] < 0) ||
      extractScalar(values.sliceMode, 0) !== 0;
    if (isTileSprite) {
      const smpHandle =
        extractSamplerHandle(values.baseColorTexture) ?? extractSamplerHandle(values.texture);
      const smpAsset =
        smpHandle === undefined ? undefined : readSnapshotAsset<SamplerAsset>(registry, smpHandle);
      if (
        smpAsset?.kind === 'sampler' &&
        (smpAsset.addressModeU !== 'repeat' || smpAsset.addressModeV !== 'repeat')
      ) {
        registry._getMetrics?.()?.increment('nineslice.tile-needs-repeat-sampler');
      }
    }
    if (slicesAndMode === undefined) return undefined;
    const candidateKey = `sprite_9slice:${key}:r${rev}:${slicesAndMode.map((v) => v.toFixed(4)).join(',')}`;
    const meshRes = this.source.ensureMesh(
      buildSpriteNineSliceMeshInput(candidateKey, slicesAndMode, pivotAndSize[0], pivotAndSize[1]),
    );
    return meshRes.ok ? candidateKey : undefined;
  }

  private buildSpriteBaseMaterialInput(
    key: number,
    asset: MaterialAsset,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    flipX: boolean,
    flipY: boolean,
    registry: AssetRegistryLike,
  ): KernelStandardMaterialInput {
    const flags = resolveMaterialRenderFlags(asset);
    const rawColor = extractColor4(values.colorTint ?? values.baseColor, [1, 1, 1, 1]);
    const isLitSprite = isSpriteLitMaterialAsset(asset);
    // Matches `packages/shader/src/sprite.wgsl` R6 mitigation: clamp unlit sprite tint to [0, 1].
    const baseColor: readonly [number, number, number, number] = isLitSprite
      ? rawColor
      : [
          Math.max(0, Math.min(1, rawColor[0])),
          Math.max(0, Math.min(1, rawColor[1])),
          Math.max(0, Math.min(1, rawColor[2])),
          Math.max(0, Math.min(1, rawColor[3])),
        ];
    const region = extractVec4(values.region, [0, 0, 1, 1]);
    const texVal = values.baseColorTexture ?? values.texture;
    const baseColorTextureKey = this.resolveMaterialTexture(registry, texVal, key);
    const samplerKey = this.resolveMaterialSampler(registry, values);
    const hasExplicitPasses =
      'passes' in asset && Array.isArray(asset.passes) && asset.passes.length > 0;
    const transparent =
      flags.transparent ||
      (!hasExplicitPasses && (baseColor[3] < 0.999 || baseColorTextureKey !== undefined));
    const spriteLitKey = isLitSprite
      ? this.customSurfaceSync.ensureSpriteLitShader(this.source)
      : undefined;
    return {
      key,
      baseColor,
      metallic: 0,
      roughness: 1,
      unlit: !isLitSprite,
      doubleSided: true,
      cullMode: 'none',
      transparent,
      alphaMode: transparent ? 'blend' : 'opaque',
      depthWrite: flags.depthWrite ?? !transparent,
      ...(flags.premultiplied
        ? { premultipliedAlpha: true, blendMode: 'premultiplied' as const }
        : {}),
      ...(flags.noBlending === undefined ? {} : { noBlending: flags.noBlending }),
      ...(flags.queue === undefined ? {} : { queue: flags.queue }),
      fog: true,
      uvTransform: computeSpriteUvTransform(region, flipX, flipY),
      ...(samplerKey === undefined ? {} : { samplerKey }),
      ...(spriteLitKey === undefined ? {} : { customShaderKey: spriteLitKey }),
      baseColorTextureKey,
    };
  }

  private buildSpriteMaterialInput(
    key: number,
    rev: number,
    asset: MaterialAsset,
    registry: AssetRegistryLike,
  ): { readonly input: KernelStandardMaterialInput; readonly meta: SpriteMaterialMeta } {
    const values = normalizeMaterialValuesToLinear(asset);
    const pivotAndSize = extractVec4(values.pivotAndSize, [0.5, 0.5, 1, 1]);
    const flipX = extractScalar(values.flipX, 0) !== 0;
    const flipY = extractScalar(values.flipY, 0) !== 0;
    const input = this.buildSpriteBaseMaterialInput(key, asset, values, flipX, flipY, registry);
    const nineSliceMeshKey = this.prepareSpriteNineSliceAndTileMetrics(
      key,
      rev,
      values,
      pivotAndSize,
      registry,
    );
    const meta: SpriteMaterialMeta = {
      revision: rev,
      baseInput: input,
      pivotX: pivotAndSize[0],
      pivotY: pivotAndSize[1],
      flipX,
      flipY,
      nineSliceMeshKey,
    };
    return { input, meta };
  }

  ensureMaterial(world: World, handle: AssetHandle): void {
    const key = Number(handle);
    if (key <= 0) return;
    // Preserve caller-supplied manual overrides registered via `host.registerMaterial`.
    if (this.manualMaterialKeys.has(String(key))) return;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return;
    const prevRev = this.materialRevisions.get(key);
    const revRes = registry.revision(handle);
    if (!revRes.ok) {
      if (prevRev === undefined) this.materialRevisions.set(key, -1);
      return;
    }
    const rev = revRes.value;
    if (prevRev === rev) {
      if (this.mediumSurfaceArtifacts.has(key)) {
        this.lastActiveMediumMaterialKey = key;
      }
      return;
    }

    const asset = readSnapshotAsset<MaterialAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'material') {
      if (prevRev === undefined) this.materialRevisions.set(key, -1);
      return;
    }
    if (asset.domain === 'light-function') {
      this.removeExtraPassMaterials(key);
      if (this.materialBaseInputs.delete(key)) {
        this.source.removeMaterial(key);
        this.replacedMaterialKeys.add(key);
      }
      this.spriteMaterials.delete(key);
      this.litMaterials.delete(key);
      this.transmissiveMaterials.delete(key);
      this.roughTransmissiveMaterials.delete(key);
      this.transmissionBackMaterials.delete(key);
      this.preTransmissionTransparentMaterials.delete(key);
      this.customParamMaterials.delete(key);
      this.stencilMaterialRefs.delete(key);
      this.scrollingMaterials.delete(key);
      this.backdropCustomMaterials.delete(key);
      this.singleLayerMediumMaterials.delete(key);
      this.uv1Materials.delete(key);
      this.lightFunctionMaterials.add(key);
      this.materialRevisions.set(key, rev);
      return;
    }
    this.lightFunctionMaterials.delete(key);
    const primaryUv =
      asset.values !== undefined ? primaryUvTextureCandidate(asset.values) : undefined;
    const primaryUvSet =
      primaryUv !== null &&
      primaryUv !== undefined &&
      typeof primaryUv === 'object' &&
      'coordinates' in primaryUv
        ? (primaryUv as { readonly coordinates?: { readonly set?: number } }).coordinates?.set
        : undefined;
    if (primaryUvSet === 1) this.uv1Materials.add(key);
    else this.uv1Materials.delete(key);
    this.removeExtraPassMaterials(key);
    const passes = 'passes' in asset ? asset.passes : undefined;
    if (Array.isArray(passes) && passes.length > 0) {
      const hasShadowCaster = passes.some(
        (pass) =>
          (pass.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.LightMode ===
          'ShadowCaster',
      );
      if (!hasShadowCaster) this.noShadowCasterMaterials.add(key);
      else this.noShadowCasterMaterials.delete(key);
    } else {
      this.noShadowCasterMaterials.delete(key);
    }
    const shadowArt = resolveShadowCasterCookedArtifact(registry, key, asset);
    if (shadowArt !== undefined) {
      this.customSurfaceSync.prewarmCookedShadowCaster(
        this.source,
        shadowArt.key,
        shadowArt.source,
        shadowArt.vertexEntry,
      );
    }

    let input: KernelStandardMaterialInput;
    const elapsedSeconds = readWorldElapsedSeconds(world);
    const forwardPassIndices = selectForwardPassIndices(asset);
    if (isSpriteMaterialAsset(asset)) {
      const built = this.buildSpriteMaterialInput(key, rev, asset, registry);
      input = built.input;
      this.spriteMaterials.set(key, built.meta);
    } else {
      const primaryPassIndex = forwardPassIndices[0] ?? 0;
      input = this.buildMaterialInput(key, asset, registry, elapsedSeconds, primaryPassIndex, key);
      this.spriteMaterials.delete(key);
      if (forwardPassIndices.length > 1) {
        const extraKeys: KernelResourceKey[] = [];
        const extraEntries: {
          readonly key: KernelResourceKey;
          readonly input: KernelStandardMaterialInput;
        }[] = [];
        for (let i = 1; i < forwardPassIndices.length; i++) {
          const passIdx = forwardPassIndices[i];
          if (passIdx === undefined) continue;
          const passMatKey = `matpass:${key}:${i}`;
          const passInput = this.buildMaterialInput(
            key,
            asset,
            registry,
            elapsedSeconds,
            passIdx,
            passMatKey,
          );
          if (this.source.ensureMaterial(passInput).ok) {
            extraKeys.push(passMatKey);
            extraEntries.push({ key: passMatKey, input: passInput });
          }
        }
        if (extraKeys.length > 0) {
          this.extraPassMaterialKeys.set(key, extraKeys);
          this.extraPassMaterialInputs.set(key, extraEntries);
        }
      }
    }
    const res = this.source.ensureMaterial(input);
    if (res.ok) this.trackUploadedMaterial(key, rev, input, prevRev !== undefined);
  }

  private removeExtraPassMaterials(key: number): void {
    const prev = this.extraPassMaterialKeys.get(key);
    if (prev !== undefined) {
      for (const extraKey of prev) {
        this.source.removeMaterial(extraKey);
      }
      this.extraPassMaterialKeys.delete(key);
    }
    this.extraPassMaterialInputs.delete(key);
  }

  getExtraPassMaterialKeys(rawMatKey: number): readonly KernelResourceKey[] | undefined {
    return this.extraPassMaterialKeys.get(rawMatKey);
  }

  private trackUploadedMaterial(
    key: number,
    revision: number,
    input: KernelStandardMaterialInput,
    replacing: boolean,
  ): void {
    this.materialRevisions.set(key, revision);
    this.materialBaseInputs.set(key, input);
    if (replacing) this.replacedMaterialKeys.add(key);
    if (input.customShaderKey !== undefined && (input.extraParams?.length ?? 0) > 0) {
      this.customParamMaterials.set(key, input.customShaderKey);
    } else {
      this.customParamMaterials.delete(key);
    }
    const isTrans = (input.transmission ?? 0) > 0 || this.backdropCustomMaterials.has(key);
    if (isTrans) {
      this.transmissiveMaterials.add(key);
      if ((input.transmission ?? 0) > 0 && (input.roughness ?? 0.5) > 0.001) {
        this.roughTransmissiveMaterials.add(key);
      } else {
        this.roughTransmissiveMaterials.delete(key);
      }
      const extraPasses = this.extraPassMaterialInputs.get(key);
      const hasBackPass =
        input.queue === RenderQueue.Transparent + 1 ||
        extraPasses?.some((p) => p.input.queue === RenderQueue.Transparent + 1) === true;
      if (hasBackPass) this.transmissionBackMaterials.add(key);
      else this.transmissionBackMaterials.delete(key);
      this.preTransmissionTransparentMaterials.delete(key);
    } else {
      this.transmissiveMaterials.delete(key);
      this.roughTransmissiveMaterials.delete(key);
      this.transmissionBackMaterials.delete(key);
      if (input.transparent === true && !this.singleLayerMediumMaterials.has(key)) {
        this.preTransmissionTransparentMaterials.add(key);
      } else {
        this.preTransmissionTransparentMaterials.delete(key);
      }
    }
    if (input.unlit !== true) this.litMaterials.add(key);
    else this.litMaterials.delete(key);
  }

  get hasSingleLayerMediumMaterials(): boolean {
    return this.singleLayerMediumMaterials.size > 0;
  }

  get singleLayerMediumMaterialCount(): number {
    return this.singleLayerMediumMaterials.size;
  }

  getActiveMediumSurfaceArtifact(): ActiveMediumSurfaceArtifact | undefined {
    if (this.lastActiveMediumMaterialKey !== undefined) {
      const active = this.mediumSurfaceArtifacts.get(this.lastActiveMediumMaterialKey);
      if (active !== undefined) return active;
    }
    for (const artifact of this.mediumSurfaceArtifacts.values()) return artifact;
    return undefined;
  }

  private registerCompiledSurfaceArtifact(
    registry: AssetRegistryLike,
    wgsl: string,
    templateIdentity: string,
    surfaceModule: string,
    isMedium: boolean,
  ): ActiveMediumSurfaceArtifact | undefined {
    const bytes = new TextEncoder().encode(wgsl);
    const digest = createMaterialArtifactDigest(bytes);
    const artifactKey = `kernel-surface:${templateIdentity}:${digest.slice(0, 16)}`;
    const receipt = createMaterialProgramArtifactReceipt({
      schema: [],
      directEntry: 'vs_main',
      vertexInputs: [
        { semantic: 'position', location: 0, format: 'float32x3' },
        { semantic: 'normal', location: 1, format: 'float32x3' },
        { semantic: 'uv', location: 2, format: 'float32x2' },
        { semantic: 'tangent', location: 3, format: 'float32x4' },
      ],
    });
    const artRegistry = registry.materialArtifactRegistry;
    if (artRegistry?.get !== undefined && artRegistry.register !== undefined) {
      if (artRegistry.get(artifactKey) === undefined) {
        artRegistry.register(
          retainMaterialRuntimeArtifact({
            key: artifactKey,
            bytes,
            digest,
            metadata: {
              module: surfaceModule,
              templateIdentity,
              templatePass: isMedium ? 'color' : 'forward',
              paramSchema: [],
              abi: receipt,
              receipt,
            },
          }),
        );
      }
    }
    const shaderReg = registry.shaderRegistry as
      | (ShaderSourceProviderLike & {
          materialArtifactDeclaration?(id: string): unknown;
          installMaterialArtifactBytes?(
            id: string,
            entry: {
              readonly bytes: Uint8Array;
              readonly digest: string;
              readonly paramSchema: readonly [];
              readonly receipt: unknown;
            },
          ): void;
        })
      | undefined;
    if (
      shaderReg?.installMaterialArtifactBytes !== undefined &&
      shaderReg.materialArtifactDeclaration?.(artifactKey) === undefined
    ) {
      try {
        shaderReg.installMaterialArtifactBytes(artifactKey, {
          bytes,
          digest,
          paramSchema: [],
          receipt,
        });
      } catch {
        // Ignore if already installed by an earlier revision.
      }
    }
    return {
      material: surfaceModule,
      specializationKey: artifactKey,
      variantSet: undefined,
      layoutIdentity: receipt.reflection.layoutIdentity,
      receiptIdentity: receipt.receiptIdentity,
      receiptGeneration: receipt.generation,
      directEntry: receipt.directEntry,
      sceneIndexEntry: receipt.sceneIndexEntry ?? receipt.directEntry,
    };
  }

  setMediumCustomBindings(
    bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): void {
    const prev = this.mediumCustomBindings;
    if (
      prev !== undefined &&
      bindings !== undefined &&
      prev.length === bindings.length &&
      prev.every((a, i) => {
        const b = bindings[i];
        if (b === undefined || a.binding !== b.binding || a.kind !== b.kind) return false;
        if (a.kind === 'texture' && b.kind === 'texture') return a.textureId === b.textureId;
        if (a.kind === 'buffer' && b.kind === 'buffer') return a.bufferId === b.bufferId;
        return true;
      })
    ) {
      return;
    }
    this.mediumCustomBindings = bindings;
    if (bindings === undefined || this.singleLayerMediumMaterials.size === 0) return;
    const mediumSlotSet = new Set(bindings.map((b) => b.binding));
    for (const key of this.singleLayerMediumMaterials) {
      const base = this.materialBaseInputs.get(key);
      if (base === undefined) continue;
      const nonMedium = (base.customBindings ?? []).filter((b) => !mediumSlotSet.has(b.binding));
      const updated: KernelStandardMaterialInput = {
        ...base,
        customBindings: [...nonMedium, ...bindings],
      };
      const res = this.source.ensureMaterial(updated);
      if (res.ok) this.materialBaseInputs.set(key, updated);
    }
  }

  isLightFunctionMaterial(key: number): boolean {
    return this.lightFunctionMaterials.has(key);
  }

  materialHasShadowCasterPass(key: number): boolean {
    return !this.noShadowCasterMaterials.has(key);
  }

  /**
   * Checks tracked distinct mesh & material handles against `world.assets` revisions in
   * O(distinct assets) so in-place `AssetRegistry.replace()` / `writeRange()` mutations
   * re-upload automatically even when no ECS entity component was touched.
   * Returns mesh keys whose underlying GPU MeshId was replaced so referencing entities re-bind.
   */
  private syncCanvasTextureVersions(world: World): void {
    if (this.canvasTextures.size === 0) return;
    for (const [sourceKey, tracked] of [...this.canvasTextures.entries()]) {
      let recreated = false;
      if (tracked.publishedMode) {
        const pub = this.publishedCanvasFrames.get(sourceKey);
        if (pub === undefined || pub.disposed) {
          if (tracked.key.length > 0) this.source.removeTexture(tracked.key);
          this.canvasTextures.delete(sourceKey);
          recreated = true;
        } else if (pub.version !== tracked.version && pub.frame !== undefined) {
          const w = pub.frame.displayWidth || pub.frame.codedWidth;
          const h = pub.frame.displayHeight || pub.frame.codedHeight;
          if (w > 0 && h > 0) {
            const up = this.uploadCanvasSource(tracked, pub.frame, w, h, pub.flipY, pub.version);
            recreated = up?.recreated === true;
          }
        }
      } else {
        const state = canvasTextureState(tracked.source);
        if (state === undefined) {
          tracked.cleanupAbort?.();
          if (tracked.key.length > 0) this.source.removeTexture(tracked.key);
          this.canvasTextures.delete(sourceKey);
          recreated = true;
        } else if (state.version !== tracked.version) {
          const extSrc = state.snapshot?.frame ?? state.canvas;
          const w = state.snapshot?.width ?? state.canvas.width;
          const h = state.snapshot?.height ?? state.canvas.height;
          if (w > 0 && h > 0) {
            const up = this.uploadCanvasSource(
              tracked,
              extSrc,
              w,
              h,
              state.flipY,
              state.version,
              state.canvas,
            );
            recreated = up?.recreated === true;
          }
        }
      }
      if (!recreated) continue;
      for (const matKey of tracked.materialKeys) {
        this.source.removeMaterial(matKey);
        this.materialRevisions.delete(matKey);
        this.ensureMaterial(world, matKey as unknown as AssetHandle);
        this.replacedMaterialKeys.add(matKey);
      }
    }
  }

  private syncCustomMaterialLiveParams(registry: AssetRegistryLike, elapsedSeconds = 0): void {
    if (this.customParamMaterials.size === 0) return;
    for (const [key, shaderKey] of this.customParamMaterials) {
      const baseInput = this.materialBaseInputs.get(key);
      if (baseInput === undefined) continue;
      const asset = readSnapshotAsset<MaterialAsset>(registry, key as unknown as AssetHandle);
      if (asset === undefined || asset.kind !== 'material') continue;
      const nextExtra = this.customSurfaceSync.repackExtraParams(
        shaderKey,
        normalizeMaterialValuesToLinear(asset),
        elapsedSeconds,
      );
      if (nextExtra === undefined) continue;
      const prevExtra = baseInput.extraParams;
      if (prevExtra !== undefined && float32Equal(prevExtra, nextExtra)) continue;
      const updatedInput: KernelStandardMaterialInput = { ...baseInput, extraParams: nextExtra };
      const res = this.source.ensureMaterial(updatedInput);
      if (res.ok) {
        this.materialBaseInputs.set(key, updatedInput);
      }
      const extraPasses = this.extraPassMaterialInputs.get(key);
      if (extraPasses !== undefined) {
        const nextEntries: {
          readonly key: KernelResourceKey;
          readonly input: KernelStandardMaterialInput;
        }[] = [];
        for (const entry of extraPasses) {
          const passShaderKey = entry.input.customShaderKey;
          if (passShaderKey === undefined) {
            nextEntries.push(entry);
            continue;
          }
          const passExtra = this.customSurfaceSync.repackExtraParams(
            passShaderKey,
            asset.values ?? {},
            elapsedSeconds,
          );
          if (passExtra === undefined) {
            nextEntries.push(entry);
            continue;
          }
          const updatedPass: KernelStandardMaterialInput = {
            ...entry.input,
            extraParams: passExtra,
          };
          if (this.source.ensureMaterial(updatedPass).ok) {
            nextEntries.push({ key: entry.key, input: updatedPass });
          } else {
            nextEntries.push(entry);
          }
        }
        this.extraPassMaterialInputs.set(key, nextEntries);
      }
    }
  }

  private syncScrollingMaterials(world: World): void {
    if (this.scrollingMaterials.size === 0) return;
    const elapsed = readWorldElapsedSeconds(world);
    for (const [key, spec] of this.scrollingMaterials) {
      const baseInput = this.materialBaseInputs.get(key);
      if (baseInput === undefined) continue;
      const uvTransform = computeScrolledUvTransform(spec, elapsed);
      const updatedInput: KernelStandardMaterialInput = { ...baseInput, uvTransform };
      const res = this.source.ensureMaterial(updatedInput);
      if (res.ok) {
        this.materialBaseInputs.set(key, updatedInput);
      }
    }
  }

  private invalidateTrackedMaterial(world: World, matKey: number): void {
    this.removeExtraPassMaterials(matKey);
    this.source.removeMaterial(matKey);
    this.materialRevisions.delete(matKey);
    this.ensureMaterial(world, matKey as unknown as AssetHandle);
    this.replacedMaterialKeys.add(matKey);
  }

  private retireMesh(key: number): void {
    this.source.removeMesh(key);
    this.meshRevisions.delete(key);
    this.meshDefaultMaterials.delete(key);
    this.meshSubmeshCounts.delete(key);
    this.meshSkinnedFlags.delete(key);
    this.meshTopologies.delete(key);
    this.meshLodChains.delete(key);
    this.meshLocalAabbs.delete(key);
  }

  private retireMaterial(key: number): void {
    this.source.removeMaterial(key);
    this.materialRevisions.delete(key);
    this.materialBaseInputs.delete(key);
    this.customParamMaterials.delete(key);
    this.spriteMaterials.delete(key);
    this.transmissiveMaterials.delete(key);
    this.backdropCustomMaterials.delete(key);
    this.litMaterials.delete(key);
    this.stencilMaterialRefs.delete(key);
    this.scrollingMaterials.delete(key);
    this.lightFunctionMaterials.delete(key);
    this.retireVariants(this.topologyVariants, `topo:${key}:`);
    this.retireVariants(this.spriteRegionVariants, `sprite_reg:${key}:`);
  }

  /** Removes the materials derived from one base material, found by their key prefix. */
  private retireVariants(variants: Map<string, KernelResourceKey>, prefix: string): void {
    for (const variantKey of variants.keys()) {
      if (!variantKey.startsWith(prefix)) continue;
      this.source.removeMaterial(variantKey);
      variants.delete(variantKey);
    }
  }

  /** Re-uploads meshes whose asset changed and retires those the registry no longer holds. */
  private syncMeshRevisions(world: World, registry: AssetRegistryLike): Set<number> | undefined {
    let replaced: Set<number> | undefined;
    for (const [key, rev] of this.meshRevisions) {
      const handle = key as unknown as AssetHandle;
      const cur = registry.revision(handle);
      if (!cur.ok) {
        if (rev >= 0) this.retireMesh(key);
      } else if (cur.value !== rev && this.ensureMesh(world, handle)) {
        replaced ??= new Set<number>();
        replaced.add(key);
      }
    }
    return replaced;
  }

  private scanTextureRevisions(registry: AssetRegistryLike): {
    replaced: boolean;
    retired: number[] | undefined;
  } {
    let replaced = false;
    let retired: number[] | undefined;
    for (const [texKey, texRev] of this.textureRevisions) {
      const cur = registry.revision(texKey as unknown as AssetHandle);
      if (!cur.ok) {
        retired ??= [];
        retired.push(texKey);
      } else if (cur.value !== texRev) replaced = true;
    }
    return { replaced, retired };
  }

  /** A replaced texture invalidates every material; otherwise only materials whose asset changed. */
  private syncMaterialRevisions(
    world: World,
    registry: AssetRegistryLike,
    anyTextureReplaced: boolean,
  ): void {
    // Invalidation re-inserts its key, so a pass that invalidates every material walks a copy.
    const tracked = anyTextureReplaced ? [...this.materialRevisions] : this.materialRevisions;
    for (const [key, rev] of tracked) {
      const cur = registry.revision(key as unknown as AssetHandle);
      if (!cur.ok) {
        if (rev >= 0) this.retireMaterial(key);
      } else if (anyTextureReplaced || cur.value !== rev)
        this.invalidateTrackedMaterial(world, key);
    }
  }

  syncTrackedRevisions(world: World): ReadonlySet<number> | undefined {
    this.currentWorld = world;
    this.refreshVideoTextures(world);
    this.syncCanvasTextureVersions(world);
    this.externalTextureSync?.syncOrdinaryTextures((matKey) => {
      this.invalidateTrackedMaterial(world, matKey);
    });
    this.syncScrollingMaterials(world);
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return undefined;
    this.gpuTextureSync?.syncRevisions(registry);
    if (
      this.meshRevisions.size === 0 &&
      this.materialRevisions.size === 0 &&
      this.textureRevisions.size === 0
    )
      return undefined;
    const replacedMeshKeys = this.syncMeshRevisions(world, registry);
    const textures = this.scanTextureRevisions(registry);
    this.syncMaterialRevisions(world, registry, textures.replaced);
    // After the materials that sampled them.
    for (const texKey of textures.retired ?? []) {
      this.source.removeTexture(texKey);
      this.textureRevisions.delete(texKey);
    }
    if (this.customParamMaterials.size > 0) {
      this.syncCustomMaterialLiveParams(registry, readWorldElapsedSeconds(world));
    }
    return replacedMeshKeys;
  }

  hasPendingEncodedTextures(): boolean {
    return this.pendingKtx2.size > 0 || this.placeholderEncodedTextures.size > 0;
  }

  clear(): void {
    this.customSurfaceSync.clear();
    this.materialVariantsSync.clear();
    this.gpuTextureSync?.dispose();
    this.externalTextureSync?.clear();
    this.meshRevisions.clear();
    this.meshHasUv1.clear();
    this.uv1MeshVariants.clear();
    this.uv1Materials.clear();
    this.meshDefaultMaterials.clear();
    this.meshSubmeshCounts.clear();
    this.meshSkinnedFlags.clear();
    this.meshTopologies.clear();
    this.meshLodChains.clear();
    this.meshLocalAabbs.clear();
    this.materialRevisions.clear();
    this.lightFunctionMaterials.clear();
    this.noShadowCasterMaterials.clear();
    this.materialBaseInputs.clear();
    this.extraPassMaterialKeys.clear();
    this.extraPassMaterialInputs.clear();
    this.customParamMaterials.clear();
    this.topologyVariants.clear();
    this.replacedMaterialKeys.clear();
    this.spriteMaterials.clear();
    this.spriteRegionVariants.clear();
    this.transmissiveMaterials.clear();
    this.roughTransmissiveMaterials.clear();
    this.transmissionBackMaterials.clear();
    this.preTransmissionTransparentMaterials.clear();
    this.backdropCustomMaterials.clear();
    this.singleLayerMediumMaterials.clear();
    this.mediumSurfaceArtifacts.clear();
    this.lastActiveMediumMaterialKey = undefined;
    this.mediumCustomBindings = undefined;
    this.litMaterials.clear();
    this.stencilMaterialRefs.clear();
    this.scrollingMaterials.clear();
    this.samplerRevisions.clear();
    this.textureRevisions.clear();
    this.placeholderEncodedTextures.clear();
    this.videoTextures.clear();
    for (const tracked of this.canvasTextures.values()) {
      tracked.cleanupAbort?.();
    }
    this.canvasTextures.clear();
    for (const pub of this.publishedCanvasFrames.values()) {
      pub.frame?.close();
    }
    this.publishedCanvasFrames.clear();
    this.manualMeshKeys.clear();
    this.manualMaterialKeys.clear();
    this.manualTextureKeys.clear();
  }
}
