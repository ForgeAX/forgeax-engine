// Admission predicates and option types for the KernelRenderGraph RenderFeature bridge.
// Kept in a companion module so `@forgeax/engine-render/kernel` preserves its frozen top-level
// public-API export set while still exposing predicates on `adaptRenderFeatureToKernel`.

import type { BufferId } from '@forgeax/engine-render-kernel';
import type { RenderFeaturePlan } from '../features/plan';
import { isRenderFeatureTextureReference } from '../features/texture-source';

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

const SUPPORTED_PASS_KINDS: ReadonlySet<string> = new Set(['compute', 'raster', 'copy']);

export type FeatureBridgeBufferReader = (
  bufferId: BufferId,
  byteLength: number,
) => Promise<Uint8Array>;

export interface AdaptRenderFeatureOptions {
  /** Optional shader lookup for `graphics-program` declarations referencing named shaders. */
  readonly resolveShaderSource?: (identifier: string) => string | undefined;
  /** Optional GPU buffer reader invoked on `notifySubmitted()` when `plan.readbacks` are declared. */
  readonly readBuffer?: FeatureBridgeBufferReader;
  /** Effective display/swapchain texture format (defaults to `'bgra8unorm'`). */
  readonly outputFormat?: GPUTextureFormat;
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
        r.resource.kind === 'texture-view' &&
        isRenderFeatureTextureReference(r.logicalTarget)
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
  entries?(): IterableIterator<{
    readonly identifier?: string;
    readonly name?: string;
    readonly wgsl?: string;
    readonly source?: string;
  }>;
}

function resolveSingleShaderIdentifier(
  reg: WorldShaderRegistryLike,
  identifier: string,
): string | undefined {
  const tpl = reg.programTemplate?.(identifier);
  const selection: Record<string, boolean> =
    tpl?.axes !== undefined
      ? Object.fromEntries(tpl.axes.map((axis) => [axis, axis === 'STORAGE_BUFFER_AVAILABLE']))
      : { ATMOSPHERE_AVAILABLE: false, STORAGE_BUFFER_AVAILABLE: true };
  const resolved = reg.resolveProgramTemplate?.(identifier, selection);
  if (resolved?.ok) {
    const wgsl =
      resolved.value.manifestEntry?.wgsl ?? resolved.value.program?.source ?? resolved.value.source;
    if (typeof wgsl === 'string' && wgsl.length > 0) return wgsl;
  }
  if (typeof reg.entries === 'function') {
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
      if (wgsl === undefined) continue;
      const count = (wgsl.match(/@group\s*\(\s*0\s*\)\s*@binding\s*\(/g) ?? []).length;
      if (count < bestBindingCount) {
        bestBindingCount = count;
        bestWgsl = wgsl;
      }
    }
    if (bestWgsl !== undefined) return bestWgsl;
  }
  return undefined;
}

export function resolveShaderFromRegistry(
  reg: WorldShaderRegistryLike | undefined,
  identifier: string,
): string | undefined {
  if (reg === undefined) return undefined;
  const direct = resolveSingleShaderIdentifier(reg, identifier);
  if (direct !== undefined) return direct;
  if (identifier.startsWith('forgeax::')) {
    return resolveSingleShaderIdentifier(
      reg,
      `forgeax_view::${identifier.slice('forgeax::'.length)}`,
    );
  }
  return undefined;
}
