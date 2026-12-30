// Device-aware cooked material program selection, per-slot specialization validation,
// and deduplicated structured diagnostic routing for EcsAssetBridge / EcsSceneBridge.
import {
  STANDARD_PARALLAX_DISPLACEMENT_BIT,
  standardMaskHasBit,
  standardProjectionMask,
  standardSharedTransmissionConflicts,
  standardTextureDefaultMask,
  standardTextureValueMask,
} from '@forgeax/engine-shader';
import type { KernelStandardMaterialInput } from '@forgeax/engine-shader/kernel-frame';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialParameter,
  MaterialPass,
  MaterialProgramAddress,
} from '@forgeax/engine-types';
import { createMaterialError, materialPassLightMode } from '@forgeax/engine-types';
import { isBuiltinStandardRuntimeSurface } from '@forgeax/engine-types/internal/material-static-switches';
import {
  isCanonicalStandardPbrMaterialShader,
  materialUsesDirectDfgLut,
  materialUsesPlanarReflection,
} from './contracts/index.js';
import type { MaterialArtifactLike } from './custom-surface-sync.js';
import type { ResolvedShadowCasterArtifact } from './scene-helpers.js';

export type { MaterialArtifactLike };
export interface MaterialCookRasterContextLike {
  readonly backend: string;
  readonly capability: string;
  readonly pipeline: string;
  readonly geometry: string;
  readonly pass: string;
  readonly profile: string;
  readonly toolchain: string;
  readonly instrumentation: string;
  readonly visibleSurface?: true | undefined;
  readonly inlineReflection?: true | undefined;
  readonly lodCoverage?: true | undefined;
  readonly viewClipping?: true | undefined;
}
export function materialProgramContextForPassLike<T extends MaterialCookRasterContextLike>(
  context: T,
  lightMode: string,
): T {
  const pass = /shadow/i.test(lightMode)
    ? 'shadow'
    : /depth/i.test(lightMode)
      ? 'depth'
      : 'forward';
  const { visibleSurface, inlineReflection, ...base } = context;
  const pipeline = /deferred|gbuffer/i.test(lightMode) ? 'deferred' : context.pipeline;
  const visible = pass === 'forward' && visibleSurface === true;
  return {
    ...base,
    pipeline,
    pass,
    ...(visible ? { visibleSurface: true as const } : {}),
    ...(inlineReflection === true && pass === 'forward' && pipeline === 'forward' && !visible
      ? { inlineReflection: true as const }
      : {}),
  } as T;
}
export function isMissingMaterialProgramError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === 'material-program-not-cooked' || code === 'material-specialization-not-cooked';
}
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
export interface MaterialSelectionHooks {
  assertStaticSelection?(
    staticSwitches: MaterialAsset['staticSwitches'],
    projection: MaterialProjectionLike | undefined,
    material: string,
    asset: MaterialAsset,
  ): void;
  findPassProgram?(
    projection: MaterialProjectionLike,
    passName: string,
    context: MaterialCookRasterContextLike,
    address: 'direct',
    vertexColorAvailable: boolean,
  ):
    | { readonly specializationKey?: string | undefined; readonly entry?: string | undefined }
    | undefined;
  selectPassProgram?(
    projection: MaterialProjectionLike,
    passName: string,
    context: MaterialCookRasterContextLike,
    address: 'direct',
    vertexColorAvailable: boolean,
  ): unknown;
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
  readonly context?: MaterialCookRasterContextLike | undefined;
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
const replicaMaterialSlotResolvers = new WeakMap<object, ReplicaMaterialSlotResolver>();
export function setReplicaMaterialSlotResolver(
  world: object,
  resolver: ReplicaMaterialSlotResolver | undefined,
): void {
  if (resolver === undefined) replicaMaterialSlotResolvers.delete(world);
  else replicaMaterialSlotResolvers.set(world, resolver);
}
export function getReplicaMaterialSlotResolver(
  world: object,
): ReplicaMaterialSlotResolver | undefined {
  return replicaMaterialSlotResolvers.get(world);
}
export function getMaterialProjectionSafe(
  registry: MaterialAdmissionRegistryLike | undefined,
  key: number,
  asset: MaterialAsset,
): MaterialProjectionLike | undefined {
  if (registry === undefined) return undefined;
  try {
    const direct = registry.getMaterialProjectionForPayload?.(asset);
    if (direct !== undefined) return direct;
    if (typeof registry.getMaterialProjection === 'function') {
      const res = registry.getMaterialProjection(key as AssetHandle);
      if (res.ok) return res.value;
    }
  } catch {
    return undefined;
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
export function compilesOn(
  context: { readonly backend?: string | undefined; readonly capability?: string | undefined },
  device: Pick<MaterialCookRasterContextLike, 'backend' | 'capability'>,
): boolean {
  if (device.capability === 'uniform-fallback') {
    return context.backend === device.backend && context.capability === 'uniform-fallback';
  }
  return context.backend !== 'webgl2';
}
function selectPreferredProgramForDevice(
  programs: readonly MaterialProjectionProgramLike[] | undefined,
  device: Pick<MaterialCookRasterContextLike, 'backend' | 'capability'>,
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
function readInstalledMaterialMetadata(
  registry: MaterialAdmissionRegistryLike,
  artifactKey: string,
): MaterialArtifactLike['metadata'] | undefined {
  const direct = registry.getMaterialArtifact?.(artifactKey);
  if (direct !== undefined) return direct.metadata;
  const shaderReg = registry.shaderRegistry as
    | (NonNullable<MaterialAdmissionRegistryLike['shaderRegistry']> & {
        materialArtifactDeclaration?(id: string): { readonly kind?: string } | undefined;
      })
    | undefined;
  if (shaderReg?.materialArtifactDeclaration?.(artifactKey)?.kind === 'template') {
    return undefined;
  }
  return shaderReg?.materialArtifact?.(artifactKey)?.metadata;
}
function scanInstalledPassArtifactKey(
  registry: MaterialAdmissionRegistryLike,
  templateId: string | undefined,
  targetMod: string | undefined,
  device: Pick<MaterialCookRasterContextLike, 'backend' | 'capability'>,
): string | undefined {
  const ids = registry.shaderRegistry?.materialShaderIdentifiers?.();
  if (templateId === undefined || targetMod === undefined || ids === undefined) return undefined;
  let fallbackKey: string | undefined;
  for (const id of ids) {
    const metadata = readInstalledMaterialMetadata(registry, id);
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
  device: MaterialCookRasterContextLike,
  hooks?: MaterialSelectionHooks,
): string | undefined {
  const explicitCooked = (pass as { readonly cookedProgramKey?: unknown }).cookedProgramKey;
  if (typeof explicitCooked === 'string' && explicitCooked.length > 0) return explicitCooked;
  const projPass =
    proj?.passes?.find((p) => p.name !== undefined && p.name === pass.name) ??
    proj?.passes?.[passIndex];
  if (proj !== undefined && projPass?.name !== undefined && hooks?.findPassProgram !== undefined) {
    try {
      const mode = String(
        (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
      );
      const exact = hooks.findPassProgram(
        proj,
        projPass.name,
        materialProgramContextForPassLike(device, mode),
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
  device: MaterialCookRasterContextLike,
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
  registry: MaterialAdmissionRegistryLike | undefined,
  key: number,
  asset: MaterialAsset,
  passIndex: number,
  device: MaterialCookRasterContextLike,
  hooks?: MaterialSelectionHooks,
): string | undefined {
  if (registry === undefined) return undefined;
  const passes = 'passes' in asset ? asset.passes : undefined;
  let proj: MaterialProjectionLike | undefined;
  try {
    proj = getMaterialProjectionSafe(registry, key, asset);
  } catch {
    return undefined;
  }
  const pass = Array.isArray(passes) ? passes[passIndex] : undefined;
  if (pass !== undefined) {
    const resolved = resolveDeclaredPassProgramKey(registry, proj, pass, passIndex, device, hooks);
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
  device: Pick<MaterialCookRasterContextLike, 'backend' | 'capability'>,
): ResolvedShadowCasterArtifact | undefined {
  const ids = registry.shaderRegistry?.materialShaderIdentifiers?.();
  if (templateId === undefined || targetMod === undefined || ids === undefined) return undefined;
  let fallback: ResolvedShadowCasterArtifact | undefined;
  for (const id of ids) {
    const metadata = readInstalledMaterialMetadata(registry, id);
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
const CUSTOM_SHADOW_WGSL_PATTERN =
  /\b(?:deform_vertex|displace_vertex|evaluate_displacement|discard)\b/;
function isOpaqueUndeformedStandardSurfaceShadow(
  asset: MaterialAsset,
  shadowPass: NonNullable<MaterialAsset['passes']>[number] | undefined,
  proj: MaterialProjectionLike | undefined,
): boolean {
  if (proj?.sourceTemplate === undefined || shadowPass === undefined) return false;
  const tags = shadowPass.renderState?.tags as Readonly<Record<string, unknown>> | undefined;
  if (tags?.SurfaceKind !== 'standard') return false;
  if (shadowPass.program?.module !== 'forgeax::default-shadow-caster') return false;
  if (
    asset.staticSwitches?.alphaClipping === true ||
    asset.staticSwitches?.alphaHash === true ||
    Number(asset.values?.alphaHash ?? 0) > 0.5 ||
    Number(asset.values?.alphaCutoff ?? 0) > 0
  ) {
    return false;
  }
  if (asset.surface?.deformation !== undefined) return false;
  const projectSources = (
    proj.sourceTemplate as {
      readonly sources?: { readonly project?: Readonly<Record<string, string>> };
    }
  ).sources?.project;
  if (projectSources !== undefined) {
    for (const src of Object.values(projectSources)) {
      if (typeof src === 'string' && CUSTOM_SHADOW_WGSL_PATTERN.test(src)) return false;
    }
  }
  return true;
}
function trySelectHookedShadowArtifact(
  registry: MaterialAdmissionRegistryLike,
  proj: MaterialProjectionLike | undefined,
  projPass: NonNullable<MaterialProjectionLike['passes']>[number] | undefined,
  explicitEntry: string | undefined,
  device: MaterialCookRasterContextLike,
  hooks?: Pick<MaterialSelectionHooks, 'findPassProgram'>,
): ResolvedShadowCasterArtifact | undefined {
  if (proj === undefined || projPass === undefined || hooks?.findPassProgram === undefined) {
    return undefined;
  }
  try {
    const selected = hooks.findPassProgram(
      proj,
      projPass.name ?? 'ShadowCaster',
      materialProgramContextForPassLike(device, 'ShadowCaster'),
      'direct',
      false,
    );
    return selected?.specializationKey === undefined
      ? undefined
      : cookedShadowArtifact(registry, selected.specializationKey, selected.entry ?? explicitEntry);
  } catch {
    return undefined;
  }
}
export function resolveShadowCasterCookedArtifact(
  registry: MaterialAdmissionRegistryLike | undefined,
  key: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContextLike,
  hooks?: Pick<MaterialSelectionHooks, 'findPassProgram'>,
): ResolvedShadowCasterArtifact | undefined {
  if (registry === undefined) return undefined;
  const passes = 'passes' in asset ? asset.passes : undefined;
  const shadowPass = Array.isArray(passes)
    ? passes.find(
        (p) =>
          p.name === 'ShadowCaster' ||
          (p.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.LightMode ===
            'ShadowCaster',
      )
    : undefined;
  const proj = getMaterialProjectionSafe(registry, key, asset);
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
  if (isOpaqueUndeformedStandardSurfaceShadow(asset, shadowPass, proj)) return undefined;
  const hooked = trySelectHookedShadowArtifact(
    registry,
    proj,
    projPass,
    explicitEntry,
    device,
    hooks,
  );
  if (hooked !== undefined) return hooked;
  return installedShadowArtifact(
    registry,
    proj?.specializationKey,
    projPass?.module ?? shadowPass?.program?.module,
    explicitEntry,
    device,
  );
}
function resolveMaterialGuidLabel(
  registry: MaterialAdmissionRegistryLike | undefined,
  key: number,
  proj: MaterialProjectionLike | undefined,
): string | undefined {
  if (typeof proj?.materialGuid === 'string' && proj.materialGuid.length > 0) {
    return proj.materialGuid;
  }
  const byHandle = registry?.guidOf?.(key as AssetHandle);
  return typeof byHandle === 'string' && byHandle.length > 0 ? byHandle : undefined;
}
function toUncookedFailure(
  revision: number,
  cause: unknown,
  materialGuid: string | undefined,
  fallbackContext: MaterialCookRasterContextLike,
): UncookedMaterialFailure {
  const errObj = cause as UncookedMaterialFailure['error'];
  const detail = (errObj.detail ?? {}) as Readonly<Record<string, unknown>>;
  const detailGuid = typeof detail.guid === 'string' ? detail.guid : materialGuid;
  const detailPass = typeof detail.pass === 'string' ? detail.pass : undefined;
  const detailCtx =
    (detail.context as MaterialCookRasterContextLike | undefined) ?? fallbackContext;
  return {
    revision,
    error: errObj,
    materialGuid: detailGuid,
    pass: detailPass,
    context: detailCtx,
  };
}
const COOKED_ONLY_PARAMETERS: ReadonlySet<string> = new Set(['planarReflection']);
const BUILTIN_SURFACE_MODULES: ReadonlySet<string> = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax::default-standard-pbr',
]);
function hasInlineSurfaceWgsl(asset: MaterialAsset | undefined): boolean {
  if (asset === undefined) return false;
  for (const p of asset.passes ?? []) {
    const raw = (p.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.SurfaceWgsl;
    if (typeof raw === 'string' && raw.trim().length > 0) return true;
  }
  return false;
}
function hasDirectUnpublishedSurfaceSource(
  registry: MaterialAdmissionRegistryLike | undefined,
  asset: MaterialAsset,
): boolean {
  if (hasInlineSurfaceWgsl(asset)) return true;
  const templates = registry?.shaderRegistry?.shaderTemplateSources?.();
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
  projection: MaterialProjectionLike | undefined,
  material = '<runtime-material>',
  asset?: MaterialAsset,
): void {
  if (projection !== undefined || isBuiltinStandardRuntimeSurface(asset)) return;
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
  device: MaterialCookRasterContextLike,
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
  device: MaterialCookRasterContextLike,
  geometry?: 'mesh' | 'skinned',
  vertexColorAvailable?: boolean,
): boolean {
  for (const projPass of proj.passes ?? []) {
    if (projPass.name !== passName) continue;
    for (const prog of projPass.programs ?? []) {
      if (programMatchesDeviceSlot(prog, device, geometry, vertexColorAvailable)) return true;
    }
  }
  return false;
}
function probePassSelectionFailure(
  proj: MaterialProjectionLike,
  passName: string,
  baseCtx: MaterialCookRasterContextLike,
  preferredGeometry: MaterialCookRasterContextLike['geometry'],
  hooks?: MaterialSelectionHooks,
): unknown {
  if (hooks?.selectPassProgram === undefined) {
    const error = createMaterialError('material-specialization-not-cooked', {
      code: 'material-specialization-not-cooked',
      material: proj.materialGuid ?? '<cooked-material>',
      staticSelection: [],
    });
    return Object.assign(new Error(error.message), error, {
      detail: { ...error.detail, pass: passName, context: baseCtx },
    });
  }
  let lastMiss: unknown;
  for (const geometry of ['mesh', 'skinned'] as const) {
    const ctx = { ...baseCtx, geometry };
    for (const vertexColor of [false, true] as const) {
      try {
        hooks.selectPassProgram(proj, passName, ctx, 'direct', vertexColor);
        return undefined;
      } catch (cause) {
        if (!isMissingMaterialProgramError(cause)) throw cause;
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
  registry: MaterialAdmissionRegistryLike | undefined,
  key: number,
  revision: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContextLike,
  hooks?: MaterialSelectionHooks,
): UncookedMaterialFailure | undefined {
  let proj: MaterialProjectionLike | undefined;
  const preGuid = registry?.guidOf?.(key as AssetHandle);
  try {
    proj = getMaterialProjectionSafe(registry, key, asset);
    const canCompileDirectOnWebGpu =
      proj === undefined &&
      preGuid === undefined &&
      (hasInlineSurfaceWgsl(asset) ||
        (device.capability !== 'uniform-fallback' &&
          hasDirectUnpublishedSurfaceSource(registry, asset)));
    if (!canCompileDirectOnWebGpu && hooks?.assertStaticSelection !== undefined) {
      hooks.assertStaticSelection(
        asset.staticSwitches,
        proj,
        preGuid ?? '<unpublished-static-material>',
        asset,
      );
    }
    assertMaterialCookedParameters(asset.parameters, proj, preGuid ?? '<runtime-material>', asset);
  } catch (cause) {
    if (isMissingMaterialProgramError(cause)) {
      return toUncookedFailure(revision, cause, preGuid, device);
    }
    throw cause;
  }
  if (
    proj === undefined ||
    typeof proj.materialGuid !== 'string' ||
    proj.sourceTemplate !== undefined
  ) {
    return undefined;
  }
  const guid = resolveMaterialGuidLabel(registry, key, proj);
  for (const pass of activeColorRasterPasses(asset)) {
    if (passHasDeviceCompatibleProgram(proj, pass.name, device)) continue;
    const mode = String(
      (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
    );
    const baseCtx = materialProgramContextForPassLike(device, mode);
    const miss = probePassSelectionFailure(proj, pass.name, baseCtx, device.geometry, hooks);
    if (miss !== undefined) {
      return toUncookedFailure(revision, miss, guid, baseCtx);
    }
  }
  return undefined;
}
function isCustomPassProgramModule(mod: string | undefined): boolean {
  return (
    typeof mod === 'string' &&
    mod.length > 0 &&
    !mod.startsWith('forgeax::') &&
    !mod.startsWith('forgeax_material::')
  );
}
function hasCustomSurfaceSourceTemplate(
  asset: MaterialAsset,
  proj: MaterialProjectionLike,
): boolean {
  if (hasInlineSurfaceWgsl(asset)) return true;
  const direct = (
    asset as { readonly surface?: { readonly module?: string; readonly model?: string } }
  ).surface;
  if (typeof direct?.model === 'string' && direct.model.length > 0) return true;
  if (typeof direct?.module === 'string' && !BUILTIN_SURFACE_MODULES.has(direct.module)) {
    return true;
  }
  for (const pass of asset.passes ?? []) {
    const slot = pass.program?.moduleSlots?.surface;
    if (typeof slot === 'string' && !BUILTIN_SURFACE_MODULES.has(slot)) return true;
    if (isCustomPassProgramModule(pass.program?.module)) return true;
  }
  const projectSources = proj.sourceTemplate?.sources?.project;
  return projectSources !== undefined && Object.keys(projectSources).length > 0;
}
function isWebGpu4BglSourceTemplateEligible(
  asset: MaterialAsset,
  proj: MaterialProjectionLike,
  device: Pick<MaterialCookRasterContextLike, 'backend' | 'capability'>,
  hasNativeCustomShader?: boolean,
): boolean {
  if (
    proj.sourceTemplate === undefined ||
    device.backend === 'webgl2' ||
    device.capability === 'uniform-fallback'
  ) {
    return false;
  }
  return hasNativeCustomShader ?? hasCustomSurfaceSourceTemplate(asset, proj);
}
export function validateDeviceMaterialSlotForProjection(
  proj: MaterialProjectionLike,
  guid: string | undefined,
  revision: number,
  asset: MaterialAsset,
  device: MaterialCookRasterContextLike,
  geometry: 'mesh' | 'skinned',
  vertexColorAvailable: boolean,
  hooks?: MaterialSelectionHooks,
  hasNativeCustomShader?: boolean,
): UncookedMaterialFailure | undefined {
  if (isWebGpu4BglSourceTemplateEligible(asset, proj, device, hasNativeCustomShader)) {
    return undefined;
  }
  for (const pass of activeColorRasterPasses(asset)) {
    if (passHasDeviceCompatibleProgram(proj, pass.name, device, geometry, vertexColorAvailable)) {
      continue;
    }
    const mode = String(
      (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
    );
    const ctx = materialProgramContextForPassLike({ ...device, geometry }, mode);
    if (hooks?.selectPassProgram === undefined) {
      const error = createMaterialError('material-specialization-not-cooked', {
        code: 'material-specialization-not-cooked',
        material: guid ?? '<cooked-material>',
        staticSelection: [],
      });
      return toUncookedFailure(
        revision,
        Object.assign(new Error(error.message), error, {
          detail: { ...error.detail, pass: pass.name, context: ctx },
        }),
        guid,
        ctx,
      );
    }
    try {
      hooks.selectPassProgram(proj, pass.name, ctx, 'direct', vertexColorAvailable);
    } catch (cause) {
      if (isMissingMaterialProgramError(cause)) {
        return toUncookedFailure(revision, cause, guid, ctx);
      }
      throw cause;
    }
  }
  return undefined;
}
export function buildSlotSpecializationDiagnosticError(
  failure: UncookedMaterialFailure,
  locator: {
    readonly entity: number;
    readonly slot: number;
    readonly materialHandle: number;
    readonly materialGuid?: string | undefined;
    readonly context?: MaterialCookRasterContextLike | undefined;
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
    (baseDetail.context as MaterialCookRasterContextLike | undefined);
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
export const WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE = 16;
const STANDARD_PBR_SAMPLED_TEXTURES = 21;
export interface MaterialSampledTextureBudget {
  readonly limit: number;
  readonly required: number;
  readonly transmission: 'none' | 'dedicated' | 'shared' | 'exceeded';
  readonly conflicts: readonly string[];
  readonly parallax: 'none' | 'parallax' | 'normal-mapping';
}
function runtimeShaderIdForPass(module: string | undefined, passName?: string): string | undefined {
  if (
    passName === 'shadow-caster' &&
    (module === 'forgeax_material::standard' || module === 'forgeax::default-standard-pbr')
  ) {
    return 'forgeax::default-shadow-caster';
  }
  if (module === 'forgeax_material::standard') return 'forgeax::default-standard-pbr';
  if (module === 'forgeax_material::unlit') return 'forgeax::default-unlit';
  return module;
}
function selectPrimaryPassShaderId(passes: readonly MaterialPass[]): string | undefined {
  const pass =
    passes.find(
      (entry) =>
        !/shadow|depth/i.test(
          String(
            (entry.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ??
              entry.name,
          ),
        ),
    ) ?? passes[0];
  return pass === undefined ? undefined : runtimeShaderIdForPass(pass.program.module, pass.name);
}
export function computeMaterialSampledTextureBudget(
  passes: readonly MaterialPass[],
  parameters: readonly MaterialParameter[] | undefined,
  values: Readonly<Record<string, unknown>>,
  limit: number = WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE,
): MaterialSampledTextureBudget | undefined {
  const shaderId = selectPrimaryPassShaderId(passes);
  if (!isCanonicalStandardPbrMaterialShader(shaderId)) return undefined;
  const presence = standardTextureValueMask(values, standardTextureDefaultMask(parameters ?? []));
  const projection = standardProjectionMask(
    (name) => values[name] ?? parameters?.find((parameter) => parameter.name === name)?.default,
  );
  const mask = presence + projection;
  const hasTransmission = typeof values.transmission === 'number';
  const conflicts = hasTransmission ? standardSharedTransmissionConflicts(mask) : [];
  const transmission: MaterialSampledTextureBudget['transmission'] = !hasTransmission
    ? 'none'
    : limit >= STANDARD_PBR_SAMPLED_TEXTURES
      ? 'dedicated'
      : conflicts.length === 0
        ? 'shared'
        : 'exceeded';
  const parallax: MaterialSampledTextureBudget['parallax'] = !standardMaskHasBit(
    mask,
    STANDARD_PARALLAX_DISPLACEMENT_BIT,
  )
    ? 'none'
    : transmission === 'shared'
      ? 'normal-mapping'
      : 'parallax';
  return {
    limit,
    required:
      (transmission === 'dedicated' || transmission === 'exceeded'
        ? STANDARD_PBR_SAMPLED_TEXTURES
        : WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE) +
      (materialUsesDirectDfgLut(parameters) ? 1 : 0) +
      (materialUsesPlanarReflection(parameters) ? 1 : 0),
    transmission,
    conflicts: transmission === 'exceeded' ? conflicts : [],
    parallax,
  };
}

import type { KernelResourceKey, KernelSceneSource } from '@forgeax/engine-shader/kernel-frame';
import type { KernelAssetBridgeCore, KernelBridgeSubmeshMeta } from './asset-bridge-core.js';
import { MaterialDomainMismatchError } from './contracts/index.js';
import {
  DEFAULT_KERNEL_MATERIAL_KEY,
  DEFAULT_KERNEL_MATERIAL_MIRRORED_KEY,
} from './scene-helpers.js';
export interface BridgeSubmeshMaterialResolveParams<TWorld> {
  readonly world: TWorld;
  readonly entityNum: number;
  readonly meshHandle: AssetHandle;
  readonly meshKey: number;
  readonly renderMeshKey: KernelResourceKey;
  readonly rawMats: readonly (AssetHandle | undefined)[];
  readonly preparing: boolean;
  readonly isSkinned: boolean;
  readonly isInterleavedDynamic: boolean;
  readonly mirrored: boolean;
  readonly forceVc: boolean;
  readonly autoSyncAssets: boolean;
  readonly meshPrepared?: boolean;
  readonly assetBridge:
    | (KernelAssetBridgeCore & {
        ensureMesh(world: TWorld, h: AssetHandle): boolean;
        ensureMaterial(world: TWorld, h: AssetHandle): boolean;
      })
    | undefined;
  readonly kernelSource: KernelSceneSource | undefined;
  readonly slotDiagnostics: MaterialSlotDiagnosticTracker;
  readonly replicaResolver: ReplicaMaterialSlotResolver | undefined;
  readonly emitError: (error: unknown) => void;
}
function handleReplicaDeferredBridgeSlot<TWorld>(
  params: BridgeSubmeshMaterialResolveParams<TWorld>,
  reportedEntity: number,
  slotIdx: number,
  replicaSlot: ReplicaMaterialSlotStatus | undefined,
): boolean {
  if (replicaSlot?.unresolvedSourceHandle === undefined) return false;
  if (!params.preparing && replicaSlot.refused?.code === 'material-specialization-not-cooked') {
    const srcHandle = replicaSlot.refused.sourceHandle;
    if (params.slotDiagnostics.shouldEmit(reportedEntity, slotIdx, srcHandle, 0, 'refused')) {
      const devCtx = params.assetBridge?.getDeviceContext();
      params.emitError(
        buildSlotSpecializationDiagnosticError(
          {
            revision: 0,
            error: Object.assign(
              new Error(
                `Material ${replicaSlot.refused.guid ?? srcHandle} specialization is not cooked`,
              ),
              { code: 'material-specialization-not-cooked' },
            ),
            materialGuid: replicaSlot.refused.guid,
            context: devCtx,
          },
          {
            entity: reportedEntity,
            slot: slotIdx,
            materialHandle: srcHandle,
            materialGuid: replicaSlot.refused.guid,
            context: devCtx,
          },
        ),
      );
    }
  }
  return true;
}
function admitExplicitBridgeSlot<TWorld>(
  params: BridgeSubmeshMaterialResolveParams<TWorld>,
  reportedEntity: number,
  slotIdx: number,
  fallbackHandle: AssetHandle | undefined,
  rawKey: number,
  reportedMatHandle: number,
): KernelResourceKey {
  const ab = params.assetBridge;
  if (params.autoSyncAssets && fallbackHandle !== undefined) {
    ab?.ensureMaterial(params.world, fallbackHandle);
  }
  if (ab?.isLightFunctionMaterial(rawKey)) {
    if (!params.preparing) {
      params.emitError(
        new MaterialDomainMismatchError({
          entity: reportedEntity,
          materialHandle: reportedMatHandle,
          consumer: 'MeshRenderer',
          expectedDomains: ['surface'],
          actualDomain: 'light-function',
        }),
      );
    }
    return 0;
  }
  const failure = ab?.getMaterialSlotFailure(rawKey, params.meshKey, params.isSkinned);
  if (failure !== undefined) {
    if (!params.preparing) {
      const sig = `${failure.context?.geometry ?? 'mesh'}:${ab?.meshHasVertexColors(params.meshKey) ? 1 : 0}`;
      if (
        params.slotDiagnostics.shouldEmit(reportedEntity, slotIdx, rawKey, failure.revision, sig)
      ) {
        params.emitError(
          buildSlotSpecializationDiagnosticError(failure, {
            entity: reportedEntity,
            slot: slotIdx,
            materialHandle: reportedMatHandle,
            context: failure.context,
          }),
        );
      }
    }
    return 0;
  }
  if (ab?.isMissingMaterialAsset(rawKey)) return 0;
  if (!params.preparing) params.slotDiagnostics.clearSlot(reportedEntity, slotIdx);
  return ab
    ? ab.ensureMeshCompatibleMaterial(
        rawKey,
        params.renderMeshKey,
        params.isInterleavedDynamic,
        params.mirrored,
        params.forceVc,
      )
    : rawKey;
}
const ensuredDefaultMaterials = new WeakMap<KernelSceneSource, Set<KernelResourceKey>>();
function ensureBridgeDefaultMaterial(
  source: KernelSceneSource | undefined,
  mirrored: boolean,
): KernelResourceKey {
  const key = mirrored ? DEFAULT_KERNEL_MATERIAL_MIRRORED_KEY : DEFAULT_KERNEL_MATERIAL_KEY;
  if (!source) return key;
  const hasFn = (source as { hasMaterial?: (k: KernelResourceKey) => boolean }).hasMaterial;
  let seen = ensuredDefaultMaterials.get(source);
  const exists = typeof hasFn === 'function' ? hasFn.call(source, key) : (seen?.has(key) ?? false);
  if (!exists) {
    source.ensureMaterial({
      key,
      baseColor: [0.5, 0.5, 0.5, 1],
      metallic: 0,
      roughness: 1,
      unlit: true,
      ...(mirrored ? { cullMode: 'front' as const, mirroredFrontFace: true } : {}),
    });
    if (!seen) {
      seen = new Set<KernelResourceKey>();
      ensuredDefaultMaterials.set(source, seen);
    }
    seen.add(key);
  }
  return key;
}
export function writeBridgeSubmeshMaterials<TWorld>(
  params: BridgeSubmeshMaterialResolveParams<TWorld>,
  outMatKeys: KernelResourceKey[],
  outRawMatKeys: number[],
): void {
  if (params.autoSyncAssets && !params.meshPrepared) {
    params.assetBridge?.ensureMesh(params.world, params.meshHandle);
  }
  const subMeta: readonly KernelBridgeSubmeshMeta[] | undefined =
    params.assetBridge?.getMeshSubmeshMeta(params.meshKey);
  const defs = params.assetBridge?.getMeshDefaultMaterials(params.meshKey);
  // Slot defaults may include materials used only by a finer cut. Emit one row per
  // published section and look up its material by slot, even for a sparse slot set.
  const subCount = Math.max(1, subMeta?.length ?? defs?.length ?? 0);
  outMatKeys.length = subCount;
  outRawMatKeys.length = subCount;
  for (let subIdx = 0; subIdx < subCount; subIdx++) {
    const slotIdx = subMeta?.[subIdx]?.materialSlotIndex ?? subIdx;
    const replicaSlot = params.replicaResolver?.(params.entityNum, slotIdx);
    const reportedEntity = replicaSlot?.sourceEntity ?? params.entityNum;
    const explicitHandle = params.rawMats[slotIdx];
    const explicitKey = explicitHandle === undefined ? 0 : Number(explicitHandle);
    if (
      explicitKey === 0 &&
      replicaSlot?.unresolvedSourceHandle !== undefined &&
      handleReplicaDeferredBridgeSlot(params, reportedEntity, slotIdx, replicaSlot)
    ) {
      outRawMatKeys[subIdx] = 0;
      outMatKeys[subIdx] = 0;
      continue;
    }
    const fallbackHandle = explicitKey > 0 ? explicitHandle : defs?.[slotIdx];
    const rawKey = fallbackHandle === undefined ? 0 : Number(fallbackHandle);
    if (rawKey > 0 && Number.isFinite(rawKey)) {
      outRawMatKeys[subIdx] = rawKey;
      outMatKeys[subIdx] = admitExplicitBridgeSlot(
        params,
        reportedEntity,
        slotIdx,
        fallbackHandle,
        rawKey,
        replicaSlot?.resolveSourceHandle?.(rawKey) ?? rawKey,
      );
    } else if (!params.preparing) {
      params.slotDiagnostics.clearSlot(reportedEntity, slotIdx);
      outRawMatKeys[subIdx] = 0;
      outMatKeys[subIdx] = ensureBridgeDefaultMaterial(params.kernelSource, params.mirrored);
    } else {
      outRawMatKeys[subIdx] = 0;
      outMatKeys[subIdx] = 0;
    }
  }
}
export function resolveBridgeSubmeshMaterials<TWorld>(
  params: BridgeSubmeshMaterialResolveParams<TWorld>,
): { readonly matKeys: KernelResourceKey[]; readonly rawMatKeys: number[] } {
  const matKeys: KernelResourceKey[] = [];
  const rawMatKeys: number[] = [];
  writeBridgeSubmeshMaterials(params, matKeys, rawMatKeys);
  return { matKeys, rawMatKeys };
}
export interface TrackedCustomParamMaterialState {
  readonly shaderKey: KernelResourceKey;
  readonly usesTime: boolean;
  syncedRevision: number;
  syncedLiveParamGen: number;
  linearValues: Readonly<
    Record<string, import('@forgeax/engine-types').MaterialValue | null | undefined>
  >;
}
export function hasUntrackedSnapshotOverride(registry: { readonly snapshot: unknown }): boolean {
  const proto = Object.getPrototypeOf(registry) as Record<string, unknown> | null;
  if (proto === null || proto === Object.prototype || typeof proto.snapshot !== 'function') {
    return false;
  }
  if (!Object.hasOwn(registry, 'snapshot')) return false;
  const fn = registry.snapshot;
  return typeof fn === 'function' && !('mock' in fn);
}
interface MaterialSlotValidationEntry {
  readonly revision: number;
  readonly specKey: string;
  readonly backend: string;
  readonly capability: string;
  readonly hasNativeCustomShader: boolean | undefined;
  readonly failure: UncookedMaterialFailure | undefined;
}
export class MaterialSlotValidationCache {
  private readonly results = new Map<number, MaterialSlotValidationEntry>();
  resolve(
    matKey: number,
    revision: number,
    proj: MaterialProjectionLike,
    guid: string | undefined,
    asset: MaterialAsset,
    device: MaterialCookRasterContextLike,
    geometry: 'mesh' | 'skinned',
    vertexColorAvailable: boolean,
    hooks?: MaterialSelectionHooks,
    hasNativeCustomShader?: boolean,
  ): UncookedMaterialFailure | undefined {
    const slotKey = matKey * 4 + (geometry === 'skinned' ? 2 : 0) + (vertexColorAvailable ? 1 : 0);
    const specKey = proj.specializationKey ?? '';
    const existing = Number.isSafeInteger(slotKey) ? this.results.get(slotKey) : undefined;
    if (
      existing !== undefined &&
      existing.revision === revision &&
      existing.specKey === specKey &&
      existing.backend === device.backend &&
      existing.capability === device.capability &&
      existing.hasNativeCustomShader === hasNativeCustomShader
    ) {
      return existing.failure;
    }
    const failure = validateDeviceMaterialSlotForProjection(
      proj,
      guid,
      revision,
      asset,
      device,
      geometry,
      vertexColorAvailable,
      hooks,
      hasNativeCustomShader,
    );
    if (Number.isSafeInteger(slotKey)) {
      this.results.set(slotKey, {
        revision,
        specKey,
        backend: device.backend,
        capability: device.capability,
        hasNativeCustomShader,
        failure,
      });
    }
    return failure;
  }
  invalidateMaterial(matKey: number): void {
    if (this.results.size === 0) return;
    const base = matKey * 4;
    if (!Number.isSafeInteger(base)) return;
    this.results.delete(base);
    this.results.delete(base + 1);
    this.results.delete(base + 2);
    this.results.delete(base + 3);
  }
  clear(): void {
    this.results.clear();
  }
}
export function selectForwardPassIndices(asset: MaterialAsset): readonly number[] {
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
export function applyStandaloneSingleLayerWaterPreviewFallback(
  vals: Readonly<Record<string, import('@forgeax/engine-types').MaterialValue>>,
  input: KernelStandardMaterialInput,
  waterNormalKey: KernelResourceKey | undefined,
): KernelStandardMaterialInput {
  const readVec3 = (
    raw: unknown,
    fallback: readonly [number, number, number],
  ): readonly [number, number, number] => {
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      const arr = raw as ArrayLike<number>;
      const x = Number(arr[0]);
      const y = Number(arr[1]);
      const z = Number(arr[2]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return [x, y, z];
    }
    return fallback;
  };
  const readNum = (raw: unknown, fallback: number): number =>
    typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
  const absorptionDist = readVec3(vals.absorptionDistanceM, [0.1, 1.5, 3.5]);
  const absorptionScale = Math.max(0.05, readNum(vals.absorptionScale, 8.0));
  const scatterCol = readVec3(vals.scatteringColor, [1.0, 1.0, 1.0]);
  const scatterScale = Math.max(0.0, readNum(vals.scatteringScalePerM, 0.05));
  const albedoTint = readVec3(vals.waterAlbedo, [0.85, 0.85, 0.85]);
  const roughness = Math.min(1, Math.max(0.02, readNum(vals.waterRoughness, 0.04)));
  // Evaluate single-layer Beer-Lambert absorption + in-scattering at a 1.5 m canonical sphere depth
  // so lake, ocean, river, custom, and far-mesh thumbnails remain visually distinct and physically shaded.
  const depthM = 1.5;
  const shadeChannel = (i: 0 | 1 | 2) => {
    const sigmaA = 1.0 / Math.max(0.05, absorptionDist[i] * absorptionScale);
    const sigmaS = Math.max(0, scatterCol[i]) * scatterScale;
    const sigmaT = Math.max(1e-4, sigmaA + sigmaS);
    const transmittance = Math.exp(-sigmaT * depthM);
    const inScatter = (sigmaS / sigmaT) * (1.0 - transmittance);
    return Math.min(1, Math.max(0.02, transmittance * 0.22 * albedoTint[i] + inScatter * 0.85));
  };
  return {
    ...input,
    baseColor: [shadeChannel(0), shadeChannel(1), shadeChannel(2), 1.0],
    roughness,
    metallic: 0.0,
    ior: 1.333,
    clearcoat: 0.9,
    clearcoatRoughness: Math.max(0.02, roughness),
    ...(waterNormalKey === undefined ? {} : { normalTextureKey: waterNormalKey }),
    transparent: false,
    alphaMode: 'opaque',
    cullMode: 'none',
    doubleSided: true,
    queue: 2000,
  };
}
export function resolveAutoSplitDoubleSidedTransmission(
  asset: MaterialAsset,
  rawFinalInput: KernelStandardMaterialInput,
  transmission: number,
  isMed: boolean,
  effQueue: number | undefined,
): {
  readonly split: boolean;
  readonly finalInput: KernelStandardMaterialInput;
} {
  const split =
    transmission > 0 &&
    !isMed &&
    (rawFinalInput.cullMode === 'none' || rawFinalInput.doubleSided === true) &&
    effQueue !== 3001 &&
    selectForwardPassIndices(asset).length <= 1;
  if (!split) return { split: false, finalInput: rawFinalInput };
  return {
    split: true,
    finalInput: {
      ...rawFinalInput,
      cullMode: 'back',
      doubleSided: false,
      queue: Math.max(rawFinalInput.queue ?? 3002, 3002),
    },
  };
}
export function resolveStagedPassKey(
  previous: readonly (string | number)[] | undefined,
  key: number,
  slotIndex: number | string,
): string {
  const slot = `matpass:${key}:${slotIndex}`;
  return previous?.includes(slot) ? `${slot}:next` : slot;
}
export function buildTransmissionBackPassInput(
  finalInput: KernelStandardMaterialInput,
  previous: readonly (string | number)[] | undefined,
  key: number,
): KernelStandardMaterialInput {
  return {
    ...finalInput,
    key: resolveStagedPassKey(previous, key, 'trans-back'),
    cullMode: 'front',
    doubleSided: false,
    queue: 3001,
  };
}
export function isDoubleSidedThinTranslucentPair(
  filterInput: KernelStandardMaterialInput,
  radianceInput: KernelStandardMaterialInput,
): boolean {
  return (
    filterInput.shadingModel === 'thin-translucent' &&
    filterInput.thinTranslucentStage === 'filter' &&
    radianceInput.shadingModel === 'thin-translucent' &&
    radianceInput.thinTranslucentStage === 'radiance' &&
    (filterInput.cullMode === 'none' || filterInput.doubleSided === true) &&
    (radianceInput.cullMode === 'none' || radianceInput.doubleSided === true)
  );
}
export function publishMaterialPassSet(
  source: {
    ensureMaterial(input: KernelStandardMaterialInput): { readonly ok: boolean };
    removeMaterial?(key: string | number): void;
  },
  extraPassKeys: Map<number, readonly (string | number)[]>,
  key: number,
  primaryInput: KernelStandardMaterialInput,
  extraInputs: readonly KernelStandardMaterialInput[],
  isReplacement: boolean,
): KernelStandardMaterialInput | undefined {
  const extraKeys: (string | number)[] = [];
  const discard = () => {
    for (const staged of extraKeys) source.removeMaterial?.(staged);
    return undefined;
  };
  // On initial admission, register pass 0 before extra passes; on hot-reload replacement,
  // stage extra passes first so a rejected pass keeps the live material untouched.
  if (!isReplacement && !source.ensureMaterial(primaryInput).ok) return undefined;
  for (const ex of extraInputs) {
    if (!source.ensureMaterial(ex).ok) {
      if (!isReplacement) source.removeMaterial?.(key);
      return discard();
    }
    extraKeys.push(ex.key);
  }
  if (isReplacement && !source.ensureMaterial(primaryInput).ok) return discard();
  extraPassKeys.set(key, extraKeys);
  return primaryInput;
}
export function resolveMultiPassForwardPlan(
  finalInput: KernelStandardMaterialInput,
  rawExtras: readonly KernelStandardMaterialInput[],
  fwdPassCount: number,
  pQueue: number,
  previous: readonly (string | number)[] | undefined,
  key: number,
): {
  readonly primary: KernelStandardMaterialInput;
  readonly extras: readonly KernelStandardMaterialInput[];
} {
  if (
    fwdPassCount === 2 &&
    rawExtras.length === 1 &&
    isDoubleSidedThinTranslucentPair(finalInput, rawExtras[0] as KernelStandardMaterialInput)
  ) {
    return buildDoubleSidedThinTranslucentLayerPlan(
      finalInput,
      rawExtras[0] as KernelStandardMaterialInput,
      pQueue,
      resolveStagedPassKey(previous, key, 1),
      resolveStagedPassKey(previous, key, 2),
      resolveStagedPassKey(previous, key, 3),
    );
  }
  return { primary: finalInput, extras: rawExtras };
}
export function buildDoubleSidedThinTranslucentLayerPlan(
  filterInput: KernelStandardMaterialInput,
  radianceInput: KernelStandardMaterialInput,
  baseQueue: number,
  backRadKey: string,
  frontFilterKey: string,
  frontRadKey: string,
): {
  readonly primary: KernelStandardMaterialInput;
  readonly extras: readonly KernelStandardMaterialInput[];
} {
  // Keep all 4 layer-ordered passes (far filter -> far radiance -> near filter -> near radiance)
  // within the pre-transmission non-OIT sub-range (`3000..3009` -> `4000..4009`) unless the caller
  // explicitly placed the surface at/above queue 3900, so outer refractive shells always read the
  // complete layer-composited interior: `(C * T_far + A_far) * T_near + A_near`.
  const qBase =
    baseQueue >= 3900 ? baseQueue : baseQueue >= 3000 && baseQueue <= 3006 ? baseQueue : 3000;
  return {
    primary: {
      ...filterInput,
      cullMode: 'front',
      doubleSided: false,
      queue: qBase,
    },
    extras: [
      {
        ...radianceInput,
        key: backRadKey,
        cullMode: 'front',
        doubleSided: false,
        queue: qBase + 1,
      },
      {
        ...filterInput,
        key: frontFilterKey,
        cullMode: 'back',
        doubleSided: false,
        queue: qBase + 2,
      },
      {
        ...radianceInput,
        key: frontRadKey,
        cullMode: 'back',
        doubleSided: false,
        queue: qBase + 3,
      },
    ],
  };
}
