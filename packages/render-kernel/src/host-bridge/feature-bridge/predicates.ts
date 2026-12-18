// Admission predicates and option types for the KernelRenderGraph RenderFeature bridge.
// Kept in a companion module so `@forgeax/engine-render/kernel` preserves its frozen top-level
// public-API export set while still exposing predicates on `adaptRenderFeatureToKernel`.

import type { BufferId } from '../../core-index.js';
import type { RenderFeaturePlan } from '../contracts/index.js';
import { isRenderFeatureTextureReference } from '../contracts/index.js';
import {
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
} from '../contracts/scene-data-catalog.js';

const FULLSCREEN_FEATURE_DECL_KEY = Symbol.for('forgeax.render.fullscreen-declaration');

export const KERNEL_ADAPTABLE_FEATURE_KEY = Symbol.for('forgeax.render.kernel-adaptable-feature');

const SUPPORTED_RESOURCE_KINDS: ReadonlySet<string> = new Set([
  'fullscreen-program',
  'compute-program',
  'graphics-program',
  'buffer',
  'texture',
  'graph-texture',
  'texture-alias',
  'sampler',
  'compute-bindings',
  'graphics-bindings',
  'vertex-data',
  'index-data',
  'scene-depth',
  'scene-noise',
  'scene-sdf',
]);

const SUPPORTED_PASS_KINDS: ReadonlySet<string> = new Set([
  'compute',
  'raster',
  'copy',
  'shadow-caster',
  'deformation-texture',
]);

export type FeatureBridgeBufferReader = (
  bufferId: BufferId,
  byteLength: number,
) => Promise<Uint8Array | undefined>;

export interface AdaptRenderFeatureOptions {
  /** Optional shader lookup for `graphics-program` declarations referencing named shaders. */
  readonly resolveShaderSource?: (identifier: string) => string | undefined;
  /** Optional GPU buffer reader invoked on `notifySubmitted()` when `plan.readbacks` are declared. */
  readonly readBuffer?: FeatureBridgeBufferReader | undefined;
  /** Effective display/swapchain texture format (defaults to `'bgra8unorm'`). */
  readonly outputFormat?: GPUTextureFormat;
  /** Effective scene depth texture format (defaults to `'depth32float'`). */
  readonly depthFormat?: GPUTextureFormat;
  /** Optional provider returning the current renderer device generation (defaults to `1`). */
  readonly getDeviceGeneration?: (() => number) | undefined;
  /** Optional physical RHI capabilities (e.g. `compute`/`storageBuffer` false on WebGL2). */
  readonly caps?: Partial<import('@forgeax/engine-types/internal/rhi').RhiCaps> | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
}

/**
 * Returns `true` when every resource and pass in `plan` is supported by the
 * `KernelRenderGraph` feature bridge (fullscreen, compute, copy, raster, intermediate RTs, readbacks).
 */
export function isKernelAdaptableRenderFeaturePlan(plan: RenderFeaturePlan): boolean {
  if ('pendingSource' in plan && plan.pendingSource !== undefined) return false;
  if (plan.native !== undefined) return false;
  for (const work of plan.work) {
    for (const r of work.resources) {
      if (
        r.kind === 'prepared-gpu-resource' &&
        ((r.resource.kind === 'texture-view' &&
          (typeof r.logicalTarget === 'string' ||
            isRenderFeatureTextureReference(r.logicalTarget) ||
            (r.logicalTarget !== undefined &&
              ((r.logicalTarget as { readonly schema?: unknown }).schema ===
                SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA ||
                (r.logicalTarget as { readonly schema?: unknown }).schema ===
                  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA)))) ||
          (r.resource.kind === 'buffer' && r.resource.value !== undefined))
      )
        continue;
      if (!SUPPORTED_RESOURCE_KINDS.has(r.kind)) return false;
    }
    for (const p of work.passes) {
      if (!SUPPORTED_PASS_KINDS.has(p.kind)) return false;
    }
  }
  return true;
}

/**
 * Predicate indicating whether a `@forgeax/engine-render` `RenderFeature` can be admitted
 * onto `KernelRenderHost` via `adaptRenderFeatureToKernel` (fullscreen or general compute/raster).
 */
export function isKernelAdaptableRenderFeature(feature: unknown): boolean {
  if (typeof feature !== 'object' || feature === null) return false;
  const record = feature as Record<PropertyKey, unknown>;
  if (record[KERNEL_ADAPTABLE_FEATURE_KEY] === false) return false;
  if (record[KERNEL_ADAPTABLE_FEATURE_KEY] === true) return true;
  if (FULLSCREEN_FEATURE_DECL_KEY in record) return true;
  if (
    typeof record.identity !== 'string' ||
    typeof record.extract !== 'function' ||
    typeof record.plan !== 'function'
  ) {
    return false;
  }
  const reqMat = record.requiredMaterialShaders;
  if (Array.isArray(reqMat) && reqMat.length > 0) return false;
  if (typeof record.onFrameReceipt === 'function') return false;
  return true;
}

/**
 * Batch admission predicate for `CreateAppOptions['features']` / `RendererOptions['features']`.
 */
export function canAdaptRenderFeaturesToKernel(features: readonly unknown[] | undefined): boolean {
  if (features === undefined || features.length === 0) return true;
  return features.every((f) => isKernelAdaptableRenderFeature(f));
}

export interface MaterialParamSchemaEntryLike {
  readonly name: string;
  readonly type: string;
}

export interface WorldShaderRegistryLike {
  programTemplate?(identifier: string): { readonly axes?: readonly string[] } | undefined;
  resolveProgramTemplate?(
    identifier: string,
    selection: Readonly<Record<string, boolean>>,
  ):
    | {
        readonly ok: true;
        readonly value: {
          readonly source?: string;
          readonly manifestEntry?: { readonly wgsl?: string };
          readonly program?: { readonly source?: string };
        };
      }
    | { readonly ok: false };
  findMaterialArtifact?(identifier: string):
    | {
        readonly ok: true;
        readonly value: {
          readonly source?: string;
          readonly program?: { readonly source?: string };
          readonly paramSchema?: readonly MaterialParamSchemaEntryLike[];
          readonly receipt?: { readonly bindings?: string; readonly sceneDepth?: string };
        };
      }
    | { readonly ok: false };
  materialShaderManifestEntry?(identifier: string):
    | {
        readonly composedWgsl?: string;
        readonly paramSchema?: string;
        readonly receipt?: { readonly bindings?: string; readonly sceneDepth?: string };
        readonly variants?: readonly {
          readonly composedWgsl?: string;
          readonly definesKey?: string;
          readonly defines?: Readonly<Record<string, boolean>>;
        }[];
      }
    | undefined;
  entries?(): IterableIterator<{
    readonly identifier?: string;
    readonly name?: string;
    readonly wgsl?: string;
    readonly source?: string;
  }>;
}

export interface ResolvedMaterialManifestInfo {
  readonly paramSchema?: readonly MaterialParamSchemaEntryLike[] | undefined;
  readonly receipt?: { readonly bindings?: string; readonly sceneDepth?: string } | undefined;
}

function parseParamSchemaJson(
  raw: string | undefined,
): readonly MaterialParamSchemaEntryLike[] | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter(
      (entry): entry is MaterialParamSchemaEntryLike =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { name?: unknown }).name === 'string' &&
        typeof (entry as { type?: unknown }).type === 'string',
    );
  } catch {
    return undefined;
  }
}

export function resolveMaterialManifestInfoFromRegistry(
  reg: WorldShaderRegistryLike | undefined,
  identifier: string,
): ResolvedMaterialManifestInfo | undefined {
  if (reg === undefined) return undefined;
  const manifest = reg.materialShaderManifestEntry?.(identifier);
  if (manifest !== undefined) {
    return {
      paramSchema: parseParamSchemaJson(manifest.paramSchema),
      receipt: manifest.receipt,
    };
  }
  const artifact = reg.findMaterialArtifact?.(identifier);
  if (artifact?.ok) {
    return {
      paramSchema: artifact.value.paramSchema,
      receipt: artifact.value.receipt,
    };
  }
  return undefined;
}

const SAMPLED_TEXTURE_BINDING_RE =
  /@group\s*\(\s*\d+\s*\)\s*@binding\s*\(\s*\d+\s*\)\s*var(?:\s*<[^>]+>)?\s+[A-Za-z0-9_]+\s*:\s*texture_(?!storage_)/g;

function countSampledTextureBindings(wgsl: string): number {
  return (wgsl.match(SAMPLED_TEXTURE_BINDING_RE) ?? []).length;
}

function readMaxSampledTextures(
  deviceLimits?: Readonly<Record<string, number>>,
): number | undefined {
  const limit = deviceLimits?.maxSampledTexturesPerShaderStage;
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

function fitsSampledTextureLimit(wgsl: string, maxSampledTextures?: number): boolean {
  return (
    maxSampledTextures === undefined || countSampledTextureBindings(wgsl) <= maxSampledTextures
  );
}

function hasManifestDefine(
  defs: Readonly<Record<string, boolean>> | undefined,
  key: string,
  axis: string,
): boolean {
  return defs?.[axis] === true || key.includes(`${axis}=true`);
}

function scoreManifestVariant(
  wgsl: string,
  defs: Readonly<Record<string, boolean>> | undefined,
  key: string,
  preferLean: boolean,
): number {
  if (!hasManifestDefine(defs, key, 'CLUSTER_FORWARD_AVAILABLE')) return -1;
  if (defs?.STORAGE_BUFFER_AVAILABLE === false || key.includes('STORAGE_BUFFER_AVAILABLE=false')) {
    return -1;
  }
  let score = 100;
  if (hasManifestDefine(defs, key, 'ATMOSPHERE_AVAILABLE')) score -= 20;
  if (hasManifestDefine(defs, key, 'EXTENDED_LIGHTING_AVAILABLE')) score -= 20;
  if (hasManifestDefine(defs, key, 'PROJECTOR_AVAILABLE')) score -= 10;
  if (hasManifestDefine(defs, key, 'LEAN_LIGHTING')) score += preferLean ? 25 : -15;
  if (hasManifestDefine(defs, key, 'ENV_BRDF_LUT')) score -= 10;
  if (wgsl.includes('texture_depth_cube_array')) score += 30;
  return score;
}

function selectPreferredManifestVariantWgsl(
  variants: readonly {
    readonly composedWgsl?: string;
    readonly definesKey?: string;
    readonly defines?: Readonly<Record<string, boolean>>;
  }[],
  maxSampledTextures?: number,
): string | undefined {
  const preferLean = maxSampledTextures !== undefined && maxSampledTextures < 21;
  let bestWgsl: string | undefined;
  let bestScore = -1;
  for (const v of variants) {
    const wgsl = v.composedWgsl;
    if (typeof wgsl !== 'string' || wgsl.length === 0) continue;
    if (!fitsSampledTextureLimit(wgsl, maxSampledTextures)) continue;
    const score = scoreManifestVariant(wgsl, v.defines, v.definesKey ?? '', preferLean);
    if (score > bestScore) {
      bestScore = score;
      bestWgsl = wgsl;
    }
  }
  return bestWgsl;
}

function resolveTemplateProgramWgsl(
  reg: WorldShaderRegistryLike,
  identifier: string,
  maxSampledTextures?: number,
): string | undefined {
  const preferLean = maxSampledTextures !== undefined && maxSampledTextures < 21;
  const tpl = reg.programTemplate?.(identifier);
  const enabledAxes = new Set([
    'STORAGE_BUFFER_AVAILABLE',
    'CLUSTER_FORWARD_AVAILABLE',
    'POINT_SHADOW_AVAILABLE',
    ...(preferLean ? ['LEAN_LIGHTING'] : []),
  ]);
  const selection: Record<string, boolean> =
    tpl?.axes !== undefined
      ? Object.fromEntries(tpl.axes.map((axis) => [axis, enabledAxes.has(axis)]))
      : {
          ATMOSPHERE_AVAILABLE: false,
          STORAGE_BUFFER_AVAILABLE: true,
          CLUSTER_FORWARD_AVAILABLE: true,
          POINT_SHADOW_AVAILABLE: true,
          ...(preferLean ? { LEAN_LIGHTING: true } : {}),
        };
  const resolved = reg.resolveProgramTemplate?.(identifier, selection);
  if (!resolved?.ok) return undefined;
  const wgsl =
    resolved.value.manifestEntry?.wgsl ?? resolved.value.program?.source ?? resolved.value.source;
  return typeof wgsl === 'string' &&
    wgsl.length > 0 &&
    fitsSampledTextureLimit(wgsl, maxSampledTextures)
    ? wgsl
    : undefined;
}

function resolveEntryFallbackWgsl(
  reg: WorldShaderRegistryLike,
  identifier: string,
  maxSampledTextures?: number,
): string | undefined {
  if (typeof reg.entries !== 'function') return undefined;
  let bestWgsl: string | undefined;
  let bestBindingCount = Number.POSITIVE_INFINITY;
  for (const entry of reg.entries()) {
    if (entry.identifier !== identifier && entry.name !== identifier) continue;
    const wgsl =
      typeof entry.source === 'string' && entry.source.length > 0
        ? entry.source
        : typeof entry.wgsl === 'string' && entry.wgsl.length > 0
          ? entry.wgsl
          : undefined;
    if (wgsl === undefined || !fitsSampledTextureLimit(wgsl, maxSampledTextures)) continue;
    const count = (wgsl.match(/@group\s*\(\s*0\s*\)\s*@binding\s*\(/g) ?? []).length;
    if (count < bestBindingCount) {
      bestBindingCount = count;
      bestWgsl = wgsl;
    }
  }
  return bestWgsl;
}

function resolveSingleShaderIdentifier(
  reg: WorldShaderRegistryLike,
  identifier: string,
  maxSampledTextures?: number,
): string | undefined {
  const matManifest = reg.materialShaderManifestEntry?.(identifier);
  if (matManifest?.variants !== undefined && matManifest.variants.length > 0) {
    const preferred = selectPreferredManifestVariantWgsl(matManifest.variants, maxSampledTextures);
    if (preferred !== undefined) return preferred;
  }
  const tplWgsl = resolveTemplateProgramWgsl(reg, identifier, maxSampledTextures);
  if (tplWgsl !== undefined) return tplWgsl;
  const matArtifact = reg.findMaterialArtifact?.(identifier);
  if (matArtifact?.ok) {
    const wgsl = matArtifact.value.source ?? matArtifact.value.program?.source;
    if (typeof wgsl === 'string' && wgsl.length > 0) return wgsl;
  }
  if (matManifest !== undefined) {
    const wgsl = matManifest.composedWgsl ?? matManifest.variants?.[0]?.composedWgsl;
    if (typeof wgsl === 'string' && wgsl.length > 0) return wgsl;
  }
  return resolveEntryFallbackWgsl(reg, identifier, maxSampledTextures);
}

export function resolveShaderFromRegistry(
  reg: WorldShaderRegistryLike | undefined,
  identifier: string,
  deviceLimits?: Readonly<Record<string, number>>,
): string | undefined {
  if (reg === undefined) return undefined;
  const maxSampledTextures = readMaxSampledTextures(deviceLimits);
  const direct = resolveSingleShaderIdentifier(reg, identifier, maxSampledTextures);
  if (direct !== undefined) return direct;
  if (identifier.startsWith('forgeax::')) {
    return resolveSingleShaderIdentifier(
      reg,
      `forgeax_view::${identifier.slice('forgeax::'.length)}`,
      maxSampledTextures,
    );
  }
  return undefined;
}
