// Device-aware cooked material program selection, per-slot specialization validation,
// and deduplicated structured diagnostic routing for KernelRenderHost / EcsAssetSync / EcsSceneSource.

import {
  assertMaterialStaticSelection,
  findMaterialPassProgram,
  type MaterialRenderProjection,
  selectMaterialPassProgram,
} from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import {
  type MaterialCookRasterContext,
  materialProgramContextForPass,
} from '@forgeax/engine-pack/material-cook';
import type { AssetHandle, MaterialAsset, MaterialProgramAddress } from '@forgeax/engine-types';
import { createMaterialError, materialPassLightMode } from '@forgeax/engine-types';
import { isMissingMaterialProgram } from '../material-program-selection';
import type { MaterialArtifactLike } from './ecs-custom-surface-sync';

export type { MaterialArtifactLike };

export interface MaterialProjectionProgramLike {
  readonly specializationKey?: string | undefined;
  readonly artifactHash?: string | undefined;
  readonly entry?: string | undefined;
  readonly address?: MaterialProgramAddress | undefined;
  readonly abi?:
    | {
        readonly vertexInputs?: readonly { readonly semantic?: string | undefined }[] | undefined;
      }
    | undefined;
  readonly context?:
    | {
        readonly backend?: string | undefined;
        readonly pass?: string | undefined;
        readonly capability?: string | undefined;
        readonly geometry?: string | undefined;
      }
    | undefined;
}

export interface MaterialProjectionTemplateSourcesLike {
  readonly engine?: Readonly<Record<string, string>> | undefined;
  readonly project?: Readonly<Record<string, string>> | undefined;
}

export interface MaterialProjectionLike {
  readonly materialGuid?: string | undefined;
  readonly specializationKey?: string | undefined;
  readonly publicationGeneration?: number | undefined;
  readonly staticSelection?: readonly string[] | undefined;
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

export interface MaterialAdmissionShaderRegistryLike {
  shaderTemplateSources?(): Readonly<Record<string, string>> | undefined;
  materialShaderIdentifiers?(): Iterable<string> | undefined;
  findMaterialArtifact?(
    identifier: string,
    mode?: 'optional' | 'required',
  ): { readonly ok: boolean; readonly value?: MaterialArtifactLike | undefined } | undefined;
  materialArtifact?(identifier: string): MaterialArtifactLike | undefined;
  findMaterialShader?(
    identifier: string,
  ): { readonly ok: boolean; readonly value?: unknown } | undefined;
  get?(identifier: string): unknown;
}

export interface MaterialAdmissionRegistryLike {
  readonly shaderRegistry?: MaterialAdmissionShaderRegistryLike | undefined;
  getMaterialArtifact?(identifier: string): MaterialArtifactLike | undefined;
  getMaterialProjectionForPayload?(material: MaterialAsset): MaterialProjectionLike | undefined;
  getMaterialProjection?(handle: AssetHandle): {
    readonly ok: boolean;
    readonly value?: MaterialProjectionLike | undefined;
  };
  guidOf?(handle: AssetHandle): string | undefined;
}

export interface ResolvedShadowCasterArtifact {
  readonly key: string;
  readonly source: string;
  readonly vertexEntry: string;
}

export interface UncookedMaterialFailure {
  readonly revision: number;
  readonly error: Error & {
    readonly code: string;
    readonly expected?: string;
    readonly hint?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  };
  readonly materialGuid?: string | undefined;
  readonly pass?: string | undefined;
  readonly context?: MaterialCookRasterContext | undefined;
}

export interface ReplicaMaterialSlotStatus {
  readonly sourceEntity?: number | undefined;
  readonly resolveSourceHandle?: ((localHandle: number) => number | undefined) | undefined;
  readonly unresolvedSourceHandle?: number | undefined;
  readonly refused?:
    | {
        readonly sourceHandle: number;
        readonly guid?: string | undefined;
        readonly code: string;
      }
    | undefined;
}

export type ReplicaMaterialSlotResolver = (
  localEntity: number,
  slotIndex: number,
) => ReplicaMaterialSlotStatus | undefined;

const replicaMaterialSlotResolvers = new WeakMap<World, ReplicaMaterialSlotResolver>();

export function setReplicaMaterialSlotResolver(
  world: World,
  resolver: ReplicaMaterialSlotResolver | undefined,
): void {
  if (resolver === undefined) replicaMaterialSlotResolvers.delete(world);
  else replicaMaterialSlotResolvers.set(world, resolver);
}

export function getReplicaMaterialSlotResolver(
  world: World,
): ReplicaMaterialSlotResolver | undefined {
  return replicaMaterialSlotResolvers.get(world);
}

export function getMaterialProjectionSafe(
  registry: MaterialAdmissionRegistryLike,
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

export function readRegistryMaterialArtifact(
  registry: MaterialAdmissionRegistryLike,
  artifactKey: string,
): MaterialArtifactLike | undefined {
  const direct = registry.getMaterialArtifact?.(artifactKey);
  if (direct !== undefined) return direct;
  const found = registry.shaderRegistry?.findMaterialArtifact?.(artifactKey, 'optional');
  if (found?.ok === true && found.value !== undefined) return found.value;
  return registry.shaderRegistry?.materialArtifact?.(artifactKey);
}

/**
 * Whether a cooked program was cooked for something this device compiles. A uniform-fallback
 * device (WebGL2) has no storage buffers, so only its own backend uniform-fallback programs
 * qualify; storage-buffer devices compile any program not cooked for WebGL2.
 */
export function compilesOn(
  context: { readonly backend?: string | undefined; readonly capability?: string | undefined },
  device: MaterialCookRasterContext,
): boolean {
  if (device.capability === 'uniform-fallback') {
    return context.backend === device.backend && context.capability === 'uniform-fallback';
  }
  return context.backend !== 'webgl2';
}

function selectPreferredProgramForDevice(
  programs: readonly MaterialProjectionProgramLike[] | undefined,
  device: MaterialCookRasterContext,
): string | undefined {
  const fitting = programs?.filter(
    (p) => typeof p.specializationKey === 'string' && compilesOn(p.context ?? {}, device),
  );
  if (fitting === undefined || fitting.length === 0) return undefined;
  const direct = (p: MaterialProjectionProgramLike) =>
    p.address === undefined || p.address === 'direct';
  return (
    fitting.find(
      (p) =>
        p.context?.backend === device.backend &&
        p.context?.capability === device.capability &&
        direct(p),
    ) ??
    fitting.find((p) => p.context?.backend === device.backend && direct(p)) ??
    fitting.find(direct) ??
    fitting[0]
  )?.specializationKey;
}

function scanInstalledPassArtifactKey(
  registry: MaterialAdmissionRegistryLike,
  templateId: string | undefined,
  targetMod: string | undefined,
  device: MaterialCookRasterContext,
): string | undefined {
  const ids = registry.shaderRegistry?.materialShaderIdentifiers?.();
  if (templateId === undefined || targetMod === undefined || ids === undefined) return undefined;
  let fallbackKey: string | undefined;
  for (const id of ids) {
    const metadata = readRegistryMaterialArtifact(registry, id)?.metadata;
    if (metadata?.templateIdentity !== templateId || metadata.module !== targetMod) continue;
    const backend = metadata.backend ?? 'webgpu';
    if (!compilesOn({ backend, capability: metadata.capability }, device)) continue;
    if (backend === device.backend) return id;
    fallbackKey ??= id;
  }
  return fallbackKey;
}

function resolveDeclaredPassProgramKey(
  registry: MaterialAdmissionRegistryLike,
  proj: MaterialProjectionLike | undefined,
  pass: NonNullable<MaterialAsset['passes']>[number],
  passIndex: number,
  device: MaterialCookRasterContext,
): string | undefined {
  const explicitCooked = (pass as { readonly cookedProgramKey?: unknown }).cookedProgramKey;
  if (typeof explicitCooked === 'string' && explicitCooked.length > 0) return explicitCooked;

  const projPass =
    proj?.passes?.find((p) => p.name !== undefined && p.name === pass.name) ??
    proj?.passes?.[passIndex];
  if (proj !== undefined && projPass?.name !== undefined) {
    try {
      const mode = String(
        (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
      );
      const exact = findMaterialPassProgram(
        proj as unknown as MaterialRenderProjection,
        projPass.name,
        materialProgramContextForPass(device, mode),
        'direct',
        false,
      );
      if (exact?.specializationKey !== undefined) return exact.specializationKey;
    } catch {
      // Fall back to compatible program filtering below.
    }
  }
  return (
    selectPreferredProgramForDevice(projPass?.programs, device) ??
    scanInstalledPassArtifactKey(
      registry,
      proj?.specializationKey,
      projPass?.module ?? pass.program?.module,
      device,
    )
  );
}

function resolveSinglePassFallbackKey(
  proj: MaterialProjectionLike | undefined,
  device: MaterialCookRasterContext,
): string | undefined {
  const allPrograms =
    proj?.passes?.flatMap((p) => (Array.isArray(p?.programs) ? p.programs : [])) ?? [];
  if (allPrograms.length === 0) {
    return typeof proj?.specializationKey === 'string' && proj.specializationKey.length > 0
      ? proj.specializationKey
      : undefined;
  }
  const forwardPrograms = allPrograms.filter(
    (p) =>
      p.context?.pass === 'forward' || p.context?.pass === 'color' || p.context?.pass === undefined,
  );
  return (
    selectPreferredProgramForDevice(forwardPrograms, device) ??
    selectPreferredProgramForDevice(allPrograms, device)
  );
}

export function resolvePassCookedArtifactKey(
  registry: MaterialAdmissionRegistryLike,
  key: number,
  asset: MaterialAsset,
  passIndex: number,
  device: MaterialCookRasterContext,
): string | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  let proj: MaterialProjectionLike | undefined;
  try {
    proj = getMaterialProjectionSafe(registry, key, asset);
  } catch {
    return undefined;
  }
  const pass = Array.isArray(passes) ? passes[passIndex] : undefined;
  if (pass !== undefined) {
    const resolved = resolveDeclaredPassProgramKey(registry, proj, pass, passIndex, device);
    if (resolved !== undefined) return resolved;
  }
  const isMedium =
    (asset as { readonly surface?: { readonly model?: string } }).surface?.model ===
    'single-layer-medium';
  if (passIndex === 0 && (isMedium || (Array.isArray(passes) && passes.length === 1))) {
    return resolveSinglePassFallbackKey(proj, device);
  }
  return undefined;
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

function cookedShadowArtifact(
  registry: MaterialAdmissionRegistryLike,
  key: string,
  entry: string | undefined,
): ResolvedShadowCasterArtifact | undefined {
  const source = readMaterialArtifactSource(readRegistryMaterialArtifact(registry, key));
  return source === undefined
    ? undefined
    : { key, source, vertexEntry: resolveShadowVertexEntry(entry, source) };
}

function installedShadowArtifact(
  registry: MaterialAdmissionRegistryLike,
  templateId: string | undefined,
  targetMod: string | undefined,
  entry: string | undefined,
  device: MaterialCookRasterContext,
): ResolvedShadowCasterArtifact | undefined {
  const ids = registry.shaderRegistry?.materialShaderIdentifiers?.();
  if (templateId === undefined || targetMod === undefined || ids !== undefined) {
    if (templateId === undefined || targetMod === undefined || ids === undefined) return undefined;
  }
  let fallback: ResolvedShadowCasterArtifact | undefined;
  for (const id of ids ?? []) {
    const metadata = readRegistryMaterialArtifact(registry, id)?.metadata;
    if (metadata?.templateIdentity !== templateId || metadata.module !== targetMod) continue;
    const backend = metadata.backend ?? 'webgpu';
    if (!compilesOn({ backend, capability: metadata.capability }, device)) continue;
    const candidate = cookedShadowArtifact(registry, id, entry);
    if (candidate === undefined) continue;
    if (backend === device.backend) return candidate;
    fallback ??= candidate;
  }
  return fallback;
}

export function resolveShadowCasterCookedArtifact(
  registry: MaterialAdmissionRegistryLike,
  key: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContext,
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
  let proj: MaterialProjectionLike | undefined;
  try {
    proj = getMaterialProjectionSafe(registry, key, asset);
  } catch {
    return undefined;
  }
  const projPass = proj?.passes?.find(
    (p) => p.name === 'ShadowCaster' || (shadowPass !== undefined && p.name === shadowPass.name),
  );
  if (shadowPass === undefined && asset.surface === undefined) return undefined;
  if (shadowPass === undefined && projPass === undefined) return undefined;
  const explicitEntry = shadowPass?.program?.vertexEntry ?? projPass?.vertexEntry;
  const preferred = selectPreferredProgramForDevice(projPass?.programs, device);
  const listed =
    preferred === undefined ? undefined : cookedShadowArtifact(registry, preferred, explicitEntry);
  if (listed !== undefined) return listed;
  if (proj !== undefined && projPass !== undefined) {
    try {
      const selected = findMaterialPassProgram(
        proj as unknown as MaterialRenderProjection,
        projPass.name ?? 'ShadowCaster',
        materialProgramContextForPass(device, 'ShadowCaster'),
        'direct',
        false,
      );
      const exact =
        selected?.specializationKey === undefined
          ? undefined
          : cookedShadowArtifact(
              registry,
              selected.specializationKey,
              selected.entry ?? explicitEntry,
            );
      if (exact !== undefined) return exact;
    } catch {
      // Fall through to scanning already-installed material shader identifiers.
    }
  }
  return installedShadowArtifact(
    registry,
    proj?.specializationKey,
    projPass?.module ?? shadowPass?.program?.module,
    explicitEntry,
    device,
  );
}

function resolveMaterialGuidLabel(
  registry: MaterialAdmissionRegistryLike,
  key: number,
  proj: MaterialProjectionLike | undefined,
): string | undefined {
  if (typeof proj?.materialGuid === 'string' && proj.materialGuid.length > 0) {
    return proj.materialGuid;
  }
  const byHandle = registry.guidOf?.(key as AssetHandle);
  return typeof byHandle === 'string' && byHandle.length > 0 ? byHandle : undefined;
}

function toUncookedFailure(
  revision: number,
  cause: unknown,
  materialGuid: string | undefined,
  fallbackContext: MaterialCookRasterContext,
): UncookedMaterialFailure {
  const errObj = cause as UncookedMaterialFailure['error'];
  const detail = (errObj.detail ?? {}) as Readonly<Record<string, unknown>>;
  const detailGuid = typeof detail.guid === 'string' ? detail.guid : materialGuid;
  const detailPass = typeof detail.pass === 'string' ? detail.pass : undefined;
  const detailCtx = (detail.context as MaterialCookRasterContext | undefined) ?? fallbackContext;
  return {
    revision,
    error: errObj,
    materialGuid: detailGuid,
    pass: detailPass,
    context: detailCtx,
  };
}

/**
 * Validates that a material has its required static-switch projection and at least one
 * compatible cooked raster program for `device` on its active forward/color passes.
 */
const COOKED_ONLY_PARAMETERS: ReadonlySet<string> = new Set(['planarReflection']);

const BUILTIN_SURFACE_MODULES: ReadonlySet<string> = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax::default-standard-pbr',
]);

function hasDirectUnpublishedSurfaceSource(
  registry: MaterialAdmissionRegistryLike,
  asset: MaterialAsset,
): boolean {
  const templates = registry.shaderRegistry?.shaderTemplateSources?.();
  if (templates === undefined) return false;
  const modules = new Set<string>();
  const direct = (asset as { readonly surface?: { readonly module?: string } }).surface?.module;
  if (typeof direct === 'string' && !BUILTIN_SURFACE_MODULES.has(direct)) modules.add(direct);
  for (const p of asset.passes ?? []) {
    const slot = p.program?.moduleSlots?.surface;
    if (typeof slot === 'string' && !BUILTIN_SURFACE_MODULES.has(slot)) modules.add(slot);
  }
  if (modules.size === 0) return false;
  for (const mod of modules) {
    if (typeof templates[mod] !== 'string' || templates[mod].length === 0) return false;
  }
  return true;
}

function assertMaterialCookedParameters(
  parameters: readonly { readonly name: string }[] | undefined,
  projection: MaterialRenderProjection | undefined,
  material = '<runtime-material>',
): void {
  if (projection !== undefined) return;
  const selection = (parameters ?? [])
    .filter((parameter) => COOKED_ONLY_PARAMETERS.has(parameter.name))
    .map((parameter) => `parameter:${parameter.name}`);
  if (selection.length === 0) return;
  const error = createMaterialError('material-specialization-not-cooked', {
    code: 'material-specialization-not-cooked',
    material,
    staticSelection: selection.sort(),
  });
  throw Object.assign(new Error(error.message), error);
}

function programMatchesDeviceSlot(
  prog: MaterialProjectionProgramLike,
  device: MaterialCookRasterContext,
  geometry: 'mesh' | 'skinned' | undefined,
  vertexColorAvailable: boolean | undefined,
): boolean {
  if (prog.address !== undefined && prog.address !== 'direct') return false;
  if (!compilesOn(prog.context ?? {}, device)) return false;
  if (
    geometry !== undefined &&
    prog.context?.geometry !== undefined &&
    prog.context.geometry !== geometry
  ) {
    return false;
  }
  if (vertexColorAvailable === false) {
    const requiresColor =
      prog.abi?.vertexInputs?.some((input) => input.semantic === 'color') === true;
    if (requiresColor) return false;
  }
  return true;
}

function passHasDeviceCompatibleProgram(
  proj: MaterialProjectionLike,
  passName: string,
  device: MaterialCookRasterContext,
  geometry?: 'mesh' | 'skinned',
  vertexColorAvailable?: boolean,
): boolean {
  for (const projPass of proj.passes ?? []) {
    if (projPass.name !== passName) continue;
    for (const prog of projPass.programs ?? []) {
      if (programMatchesDeviceSlot(prog, device, geometry, vertexColorAvailable)) return true;
    }
  }
  return device.capability !== 'uniform-fallback' && proj.sourceTemplate !== undefined;
}

function probePassSelectionFailure(
  proj: MaterialProjectionLike,
  passName: string,
  baseCtx: MaterialCookRasterContext,
  preferredGeometry: MaterialCookRasterContext['geometry'],
): unknown {
  let lastMiss: unknown;
  for (const geometry of ['mesh', 'skinned'] as const) {
    const ctx = { ...baseCtx, geometry };
    for (const vertexColor of [false, true] as const) {
      try {
        selectMaterialPassProgram(
          proj as unknown as MaterialRenderProjection,
          passName,
          ctx,
          'direct',
          vertexColor,
        );
        return undefined;
      } catch (cause) {
        if (!isMissingMaterialProgram(cause)) throw cause;
        if (geometry === preferredGeometry && !vertexColor) lastMiss = cause;
        else lastMiss ??= cause;
      }
    }
  }
  return lastMiss;
}

function activeColorRasterPasses(asset: MaterialAsset) {
  return (asset.passes ?? []).filter(
    (pass) =>
      pass?.program !== undefined &&
      materialPassLightMode(pass) !== 'Deferred' &&
      materialPassLightMode(pass) !== 'ShadowCaster',
  );
}

export function validateDeviceMaterialAdmission(
  registry: MaterialAdmissionRegistryLike,
  key: number,
  revision: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContext,
): UncookedMaterialFailure | undefined {
  let proj: MaterialProjectionLike | undefined;
  const preGuid = registry.guidOf?.(key as AssetHandle);
  try {
    proj = getMaterialProjectionSafe(registry, key, asset);
    const canCompileDirectOnWebGpu =
      proj === undefined &&
      preGuid === undefined &&
      device.capability !== 'uniform-fallback' &&
      hasDirectUnpublishedSurfaceSource(registry, asset);
    if (!canCompileDirectOnWebGpu) {
      assertMaterialStaticSelection(
        asset.staticSwitches,
        proj as MaterialRenderProjection | undefined,
        preGuid ?? '<unpublished-static-material>',
        asset,
      );
    }
    assertMaterialCookedParameters(
      asset.parameters,
      proj as MaterialRenderProjection | undefined,
      preGuid ?? '<runtime-material>',
    );
  } catch (cause) {
    if (isMissingMaterialProgram(cause)) {
      return toUncookedFailure(revision, cause, preGuid, device);
    }
    throw cause;
  }
  if (proj === undefined || typeof proj.materialGuid !== 'string') return undefined;
  const guid = resolveMaterialGuidLabel(registry, key, proj);
  for (const pass of activeColorRasterPasses(asset)) {
    if (passHasDeviceCompatibleProgram(proj, pass.name, device)) continue;
    const mode = String(
      (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
    );
    const baseCtx = materialProgramContextForPass(device, mode);
    const miss = probePassSelectionFailure(proj, pass.name, baseCtx, device.geometry);
    if (miss !== undefined) {
      return toUncookedFailure(revision, miss, guid, baseCtx);
    }
  }
  return undefined;
}

export function validateDeviceMaterialSlotForProjection(
  proj: MaterialProjectionLike,
  guid: string | undefined,
  revision: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContext,
  geometry: 'mesh' | 'skinned',
  vertexColorAvailable: boolean,
): UncookedMaterialFailure | undefined {
  for (const pass of activeColorRasterPasses(asset)) {
    if (passHasDeviceCompatibleProgram(proj, pass.name, device, geometry, vertexColorAvailable)) {
      continue;
    }
    const mode = String(
      (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
    );
    const ctx = materialProgramContextForPass({ ...device, geometry }, mode);
    try {
      selectMaterialPassProgram(
        proj as unknown as MaterialRenderProjection,
        pass.name,
        ctx,
        'direct',
        vertexColorAvailable,
      );
    } catch (cause) {
      if (isMissingMaterialProgram(cause)) {
        return toUncookedFailure(revision, cause, guid, ctx);
      }
      throw cause;
    }
  }
  return undefined;
}

/** Exact per-slot geometry & vertex-color validation when binding a material to a mesh slot. */
export function validateDeviceMaterialSlotForMesh(
  registry: MaterialAdmissionRegistryLike,
  key: number,
  revision: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContext,
  geometry: 'mesh' | 'skinned',
  vertexColorAvailable: boolean,
): UncookedMaterialFailure | undefined {
  let proj: MaterialProjectionLike | undefined;
  try {
    proj = getMaterialProjectionSafe(registry, key, asset);
  } catch (cause) {
    if (isMissingMaterialProgram(cause)) {
      return toUncookedFailure(revision, cause, registry.guidOf?.(key as AssetHandle), {
        ...device,
        geometry,
      });
    }
    throw cause;
  }
  if (proj === undefined || typeof proj.materialGuid !== 'string') return undefined;
  const guid = resolveMaterialGuidLabel(registry, key, proj);
  return validateDeviceMaterialSlotForProjection(
    proj,
    guid,
    revision,
    asset,
    device,
    geometry,
    vertexColorAvailable,
  );
}

export function buildSlotSpecializationDiagnosticError(
  failure: UncookedMaterialFailure,
  locator: {
    readonly entity: number;
    readonly slot: number;
    readonly materialHandle: number;
    readonly materialGuid?: string | undefined;
    readonly context?: MaterialCookRasterContext | undefined;
  },
): Error & {
  readonly code: 'material-specialization-not-cooked';
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>>;
} {
  const base = failure.error;
  const baseDetail = (base.detail ?? {}) as Readonly<Record<string, unknown>>;
  const guid =
    locator.materialGuid ??
    failure.materialGuid ??
    (typeof baseDetail.guid === 'string' ? baseDetail.guid : undefined);
  const context =
    locator.context ??
    failure.context ??
    (baseDetail.context as MaterialCookRasterContext | undefined);
  const pass = failure.pass ?? (typeof baseDetail.pass === 'string' ? baseDetail.pass : 'forward');
  const detail: Readonly<Record<string, unknown>> = Object.freeze({
    ...baseDetail,
    entity: locator.entity,
    slot: locator.slot,
    materialHandle: locator.materialHandle,
    ...(guid === undefined ? {} : { materialGuid: guid, guid }),
    pass,
    ...(context === undefined ? {} : { context, requestedContext: context }),
  });
  const err = new Error(
    base.message || `Material specialization not cooked for slot ${locator.slot}`,
  );
  if (typeof base.stack === 'string') err.stack = base.stack;
  return Object.assign(err, {
    code: 'material-specialization-not-cooked' as const,
    expected:
      base.expected ??
      'a cooked material specialization matching the active device and pass context',
    hint:
      base.hint ?? 'cook and publish the required backend/capability program or rebind the slot',
    retryable: false,
    detail,
  });
}

/** Deduplicates per-(entity, slot) diagnostic emissions across steady 60 FPS frames. */
export class MaterialSlotDiagnosticTracker {
  private readonly active = new Map<string, string>();
  private readonly byEntity = new Map<number, Set<string>>();

  shouldEmit(
    entity: number,
    slot: number,
    materialHandle: number,
    revision: number,
    extraSig = '',
  ): boolean {
    const slotKey = `${entity}:${slot}`;
    const sig = `${materialHandle}:${revision}:${extraSig}`;
    if (this.active.get(slotKey) === sig) return false;
    this.active.set(slotKey, sig);
    let slots = this.byEntity.get(entity);
    if (slots === undefined) {
      slots = new Set();
      this.byEntity.set(entity, slots);
    }
    slots.add(slotKey);
    return true;
  }

  clearSlot(entity: number, slot: number): void {
    if (this.active.size === 0) return;
    const slotKey = `${entity}:${slot}`;
    if (!this.active.delete(slotKey)) return;
    const slots = this.byEntity.get(entity);
    if (slots !== undefined) {
      slots.delete(slotKey);
      if (slots.size === 0) this.byEntity.delete(entity);
    }
  }

  forgetEntity(entity: number): void {
    if (this.byEntity.size === 0) return;
    const slots = this.byEntity.get(entity);
    if (slots === undefined) return;
    for (const slotKey of slots) this.active.delete(slotKey);
    this.byEntity.delete(entity);
  }

  clear(): void {
    this.active.clear();
    this.byEntity.clear();
  }
}
