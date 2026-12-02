import {
  type GraphTexture,
  type GraphTextureView,
  type RenderGraphBuilder,
  RenderGraphError,
  type RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import { err, ok, type Result } from '@forgeax/engine-types';
import { featureScopeKey } from './frame-plan';
import type { RenderFeaturePlanExecution } from './host';
import type { RenderFeatureGraphTargetResolver } from './render-graph-raster';
import { isRenderFeatureGraphTextureTarget, type RenderFeatureTargetHandle } from './targets';
import {
  isRenderFeatureTextureReference,
  type RenderFeatureTextureReference,
} from './texture-source';

interface ResolvedGraphTextureTarget {
  readonly texture: GraphTexture;
  readonly view: GraphTextureView;
  readonly label: string;
  readonly scope: string;
}

export interface RenderFeatureGraphTextureTargets {
  readonly textures: Map<string, GraphTexture>;
  readonly views: Map<string, GraphTextureView>;
  readonly descriptors: Map<string, string>;
  readonly targets: Map<RenderFeatureTargetHandle, ResolvedGraphTextureTarget>;
}

export function createRenderFeatureGraphTextureTargets(): RenderFeatureGraphTextureTargets {
  return { textures: new Map(), views: new Map(), descriptors: new Map(), targets: new Map() };
}

function graphTextureError(
  target: RenderFeatureTargetHandle,
  expected: string,
  hint: string,
  field: string,
  detailExpected: string,
  actual: string,
): RenderGraphError {
  return new RenderGraphError({
    code: 'resource-descriptor-invalid',
    expected,
    hint,
    detail: {
      resourceLabel: target.name ?? 'feature-texture',
      field,
      expected: detailExpected,
      actual,
    },
  });
}

function allocationDescriptorConflict(
  target: RenderFeatureTargetHandle,
  expected: string,
  actual: string,
): RenderGraphError {
  return graphTextureError(
    target,
    'one immutable graph texture descriptor for each owner-scoped allocation key',
    'use a distinct allocationKey when a feature needs another texture descriptor',
    'descriptor',
    expected,
    actual,
  );
}

/** Imported targets retain the same allocation/view route as locally created targets. */
export function retainImportedGraphTextureTarget(
  state: RenderFeatureGraphTextureTargets,
  target: RenderFeatureTargetHandle,
  resolved: ResolvedGraphTextureTarget,
): void {
  const fingerprint = descriptorFingerprint(target);
  if (fingerprint === undefined) throw new Error('Shared graph target descriptor is invalid');
  const scope = target.allocationScope ?? resolved.scope;
  const allocationKey = JSON.stringify([scope, target.allocationKey]);
  const previousFingerprint = state.descriptors.get(allocationKey);
  if (previousFingerprint !== undefined && previousFingerprint !== fingerprint)
    throw allocationDescriptorConflict(target, previousFingerprint, fingerprint);
  const previousTexture = state.textures.get(allocationKey);
  if (previousTexture !== undefined && previousTexture !== resolved.texture)
    throw graphTextureError(
      target,
      'one shared graph texture for each owner-scoped allocation key',
      'use distinct allocation keys for distinct shared resources',
      'allocationKey',
      'one physical resource',
      'multiple imports',
    );
  state.textures.set(allocationKey, resolved.texture);
  state.views.set(targetKey(scope, target), resolved.view);
  state.descriptors.set(allocationKey, fingerprint);
  state.targets.set(target, resolved);
}

function targetKey(scope: string, target: RenderFeatureTargetHandle): string {
  const view = target.view ?? {};
  return JSON.stringify([
    target.allocationScope ?? scope,
    target.allocationKey,
    view.dimension ?? '',
    view.baseMipLevel ?? 0,
    view.mipLevelCount ?? '',
    view.baseArrayLayer ?? 0,
    view.arrayLayerCount ?? '',
    view.aspect ?? '',
    view.format ?? '',
  ]);
}

function collectTargets(
  executions: readonly RenderFeaturePlanExecution[],
): Map<RenderFeatureTargetHandle, string> {
  const result = new Map<RenderFeatureTargetHandle, string>();
  for (const execution of executions) {
    for (const target of execution.retainedTextureTargets ?? [])
      if (isRenderFeatureGraphTextureTarget(target)) result.set(target, execution.scope ?? '');
    for (const pass of execution.passes) collectPassTargets(pass, execution.scope, result);
  }
  return result;
}

function descriptorFingerprint(target: RenderFeatureTargetHandle): string | undefined {
  const descriptor = target.descriptor;
  if (descriptor === undefined) return undefined;
  const { size } = descriptor;
  const width = size.width;
  const height = size.height;
  const depthOrArrayLayers = size.depthOrArrayLayers ?? 1;
  if (
    descriptor.format !== target.format ||
    (descriptor.sampleCount ?? 1) !== target.sampleCount ||
    ![width, height, depthOrArrayLayers].every((value) => Number.isSafeInteger(value) && value > 0)
  )
    return undefined;
  const view = target.view ?? {};
  if (
    view.format !== undefined &&
    view.format !== descriptor.format &&
    !(descriptor.viewFormats ?? []).includes(view.format)
  )
    return undefined;
  if (!validGraphTextureViewRange(target)) return undefined;
  return JSON.stringify({
    format: descriptor.format,
    lifetime: descriptor.lifetime ?? 'transient',
    width,
    height,
    depthOrArrayLayers,
    usage: descriptor.usage ?? 0,
    mipLevelCount: descriptor.mipLevelCount ?? 1,
    sampleCount: descriptor.sampleCount ?? 1,
    dimension: descriptor.dimension ?? '2d',
    viewFormats: [...(descriptor.viewFormats ?? [])].sort(),
    domain: descriptor.domain ?? '',
  });
}

export function prepareRenderFeatureGraphTextureTargets<Frame extends RenderGraphFrame>(
  builder: RenderGraphBuilder<Frame>,
  state: RenderFeatureGraphTextureTargets,
  executions: readonly RenderFeaturePlanExecution[],
): Result<void, RenderGraphError> {
  for (const [target, scope] of collectTargets(executions)) {
    const targetAllocationKey = target.allocationKey;
    if (targetAllocationKey === undefined)
      return err(
        graphTextureError(
          target,
          'a graph texture target with an allocation key',
          'declare a stable allocationKey for each graph texture target',
          'allocationKey',
          'string',
          'missing',
        ),
      );
    if (invalidGraphAllocationScope(target))
      return err(
        graphTextureError(
          target,
          'a non-empty graph texture allocation scope override',
          'use a stable feature resource owner scope for an explicit override',
          'allocationScope',
          'string',
          typeof target.allocationScope,
        ),
      );
    const key = targetKey(scope, target);
    if (state.targets.has(target)) continue;
    const allocationScope = target.allocationScope ?? scope;
    const allocationKey = JSON.stringify([allocationScope, targetAllocationKey]);
    const fingerprint = descriptorFingerprint(target);
    if (fingerprint === undefined)
      return err(
        graphTextureError(
          target,
          'a graph texture target descriptor and view range consistent with its format and sample count',
          'declare a valid immutable texture descriptor and an in-bounds view',
          'descriptor',
          'valid',
          'inconsistent',
        ),
      );
    const previousFingerprint = state.descriptors.get(allocationKey);
    if (previousFingerprint !== undefined && previousFingerprint !== fingerprint)
      return err(allocationDescriptorConflict(target, previousFingerprint, fingerprint));
    let texture = state.textures.get(allocationKey);
    const label = `feature-texture:${allocationKey}`;
    if (texture === undefined) {
      if (target.descriptor === undefined)
        return err(
          graphTextureError(
            target,
            'a graph texture target with an immutable texture descriptor',
            'declare the graph-texture resource descriptor in the feature plan',
            'descriptor',
            'present',
            'missing',
          ),
        );
      const created = builder.createTexture(label, target.descriptor);
      if (!created.ok) return created;
      texture = created.value;
      state.textures.set(allocationKey, texture);
      state.descriptors.set(allocationKey, fingerprint);
    }
    let view = state.views.get(key);
    if (view === undefined) {
      const created = builder.view(texture, target.view ?? {});
      if (!created.ok) return created;
      view = created.value;
      state.views.set(key, view);
    }
    state.targets.set(target, { texture, view, label, scope });
  }
  return ok(undefined);
}

export function graphTextureTargetResolver(
  state: RenderFeatureGraphTextureTargets,
  fallback: RenderFeatureGraphTargetResolver,
): RenderFeatureGraphTargetResolver {
  return (target) => {
    if (isRenderFeatureTextureReference(target)) {
      return scopedGraphTextureTarget(state, target.name, target.viewIdentity, target)?.[1];
    }
    if (typeof target === 'object' && isRenderFeatureGraphTextureTarget(target)) {
      const resolved = state.targets.get(target);
      if (resolved !== undefined) return resolved;
      const scope = target.allocationScope;
      if (scope === undefined) return undefined;
      const allocationKey = JSON.stringify([scope, target.allocationKey]);
      if (state.descriptors.get(allocationKey) !== descriptorFingerprint(target)) return undefined;
      const texture = state.textures.get(allocationKey);
      const view = state.views.get(targetKey(scope, target));
      return texture === undefined || view === undefined ? undefined : { texture, view };
    }
    return fallback(target);
  };
}

function validGraphTextureViewRange(target: RenderFeatureTargetHandle): boolean {
  const descriptor = target.descriptor;
  if (descriptor === undefined) return false;
  const view = target.view ?? {};
  const baseArrayLayer = view.baseArrayLayer ?? 0;
  const arrayLayerCount =
    view.arrayLayerCount ?? (descriptor.size.depthOrArrayLayers ?? 1) - baseArrayLayer;
  const baseMipLevel = view.baseMipLevel ?? 0;
  const mipLevelCount = view.mipLevelCount ?? (descriptor.mipLevelCount ?? 1) - baseMipLevel;
  return (
    validSubresourceRange(
      baseArrayLayer,
      arrayLayerCount,
      descriptor.size.depthOrArrayLayers ?? 1,
    ) && validSubresourceRange(baseMipLevel, mipLevelCount, descriptor.mipLevelCount ?? 1)
  );
}

function addGraphTarget(
  result: Map<RenderFeatureTargetHandle, string>,
  candidate: unknown,
  scope: string | undefined,
): void {
  if (isRenderFeatureGraphTextureTarget(candidate)) result.set(candidate, scope ?? '');
}

function collectPassTargets(
  pass: RenderFeaturePlanExecution['passes'][number],
  scope: string | undefined,
  result: Map<RenderFeatureTargetHandle, string>,
): void {
  for (const readback of pass.textureReadbacks ?? [])
    addGraphTarget(result, readback.target, scope);
  for (const attachment of pass.graphics?.attachments.colors ?? [])
    addGraphTarget(result, attachment.resource, scope);
  addGraphTarget(result, pass.graphics?.attachments.depthStencil?.resource, scope);
  for (const target of pass.graphics?.sampledTargets ?? []) addGraphTarget(result, target, scope);
  for (const target of pass.resolvedGpuCompute?.sampledTargets ?? [])
    addGraphTarget(result, target, scope);
  for (const target of pass.resolvedGpuCompute?.storageTargets ?? [])
    addGraphTarget(result, target, scope);
  for (const draw of pass.graphics?.draws ?? [])
    for (const reference of draw.bindings) {
      const binding = pass.resolvedGraphics?.resolve(reference);
      if (binding?.kind !== 'bindings') continue;
      for (const target of Object.values(binding.descriptor?.values ?? {}))
        addGraphTarget(result, target, scope);
    }
}

function validSubresourceRange(start: number, count: number, capacity: number): boolean {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(count) &&
    start >= 0 &&
    count >= 1 &&
    start + count <= capacity
  );
}

function invalidGraphAllocationScope(target: RenderFeatureTargetHandle): boolean {
  return (
    target.allocationScope !== undefined &&
    (typeof target.allocationScope !== 'string' || target.allocationScope.length === 0)
  );
}

/** Equal logical aliases resolve to the same physical view. */
export function scopedGraphTextureTarget(
  state: RenderFeatureGraphTextureTargets,
  name: string,
  viewIdentity: string,
  reference?: RenderFeatureTextureReference,
) {
  const scope = featureScopeKey({ view: viewIdentity });
  let first: [RenderFeatureTargetHandle, ResolvedGraphTextureTarget] | undefined;
  for (const entry of state.targets) {
    const [target, resolved] = entry;
    if (target.name !== name || resolved.scope !== scope) continue;
    if (
      reference !== undefined &&
      (target.producerIdentity !== reference.featureIdentity || target.format !== reference.format)
    )
      continue;
    if (first === undefined) first = entry;
    else if (resolved.texture !== first[1].texture || resolved.view !== first[1].view)
      return undefined;
  }
  return first;
}

/** A capture can retain a view only when all matching aliases name one resource. */
export function viewGraphTextureAliases(
  state: RenderFeatureGraphTextureTargets,
  viewIdentity: string,
  captureName: string | undefined,
) {
  const viewScope = featureScopeKey({ view: viewIdentity });
  const aliases = new Map<string, string>();
  let captureTarget: GraphTextureView | undefined;
  let captureLabel: string | undefined;
  let ambiguousCapture = false;
  for (const [target, resolved] of state.targets) {
    if (target.name === undefined || resolved.scope !== viewScope) continue;
    aliases.set(target.name, resolved.label);
    if (target.name === captureName) {
      if (captureLabel !== undefined && resolved.label !== captureLabel) ambiguousCapture = true;
      captureLabel = resolved.label;
      captureTarget = resolved.view;
    }
  }
  return { aliases, captureTarget: ambiguousCapture ? undefined : captureTarget };
}
