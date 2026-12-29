import {
  type AssetRegistry,
  findMaterialPassProgram,
  runtimeMaterialShaderId,
} from '@forgeax/engine-assets-runtime';
import { type AssetContentLease, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { Disabled, Entity, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  type MaterialCookRasterContext,
  materialProgramContextKey,
} from '@forgeax/engine-pack/material-cook';
import {
  CapsuleShadow,
  Instances,
  Layer,
  Lines,
  Materials,
  MeshFilter,
  MeshRenderer,
  Points,
  resolveVisibility,
  ShadowParticipation,
  SortKey,
  Visibility,
} from '@forgeax/engine-render';
import { GlyphText } from '@forgeax/engine-render/authoring';
import {
  getRegisteredRenderWorldExtensionComponents,
  isReflectedTransform,
  type SourceMaterialProgramDemand,
} from '@forgeax/engine-render/internal';
import {
  ChildOf,
  Cloth,
  Flesh,
  GlobalTransform,
  Mobility,
  MorphWeights,
  Transform,
} from '@forgeax/engine-scene';
import {
  assertSceneRosterObservation,
  captureSceneSourceGuard,
  isSceneRosterObservation,
  type SceneRosterObservation,
  type SceneSourceGuard,
} from '@forgeax/engine-scene/internal';
import { type AssetHandle, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import { readCandidateSkinBinding } from './candidate-skin-binding';
import { DynamicGeometryError } from './dynamic-geometry';
import { MaterialResource, ownDetachedMaterialSnapshot } from './material-resource';
import { capturePublicationProgram } from './programs';
import type { MeshPipelinePreparation } from './record';
import type {
  DispatchEntry,
  MaterialSnapshot,
  MaterialSnapshotContexts,
  RenderableSnapshot,
  TransformSnapshot,
  VisibilitySnapshot,
} from './render-scene-types';
export function copyScenePose(
  out: Float32Array,
  at: number,
  col: ArrayLike<number>,
  off: number,
): void {
  for (let i = 0; i < 16; i++) out[at + i] = col[off + i] ?? 0;
}
export class ScenePose {
  constructor(
    public poseColumn: Float32Array,
    public poseOffset: number,
  ) {}
}
export class CapturedSceneTransform extends ScenePose implements TransformSnapshot {
  #win: Float32Array | undefined;
  get world(): Float32Array {
    this.#win ??= this.poseColumn.slice(this.poseOffset, this.poseOffset + 16);
    return this.#win;
  }
  retain(): CapturedSceneTransform {
    return new CapturedSceneTransform(this.poseColumn, this.poseOffset);
  }
  static storage(s: TransformSnapshot): Float32Array | CapturedSceneTransform {
    return s instanceof CapturedSceneTransform ? s : s.world;
  }
  static column(s: Float32Array | ScenePose): Float32Array;
  static column(s: ArrayLike<number> | ScenePose): ArrayLike<number>;
  static column(s: ArrayLike<number> | ScenePose): ArrayLike<number> {
    return s instanceof ScenePose ? s.poseColumn : s;
  }
  static offset(s: ArrayLike<number> | ScenePose): number {
    return s instanceof ScenePose ? s.poseOffset : 0;
  }
  static write(out: Float32Array, at: number, s: TransformSnapshot): void {
    const st = CapturedSceneTransform.storage(s);
    copyScenePose(out, at, CapturedSceneTransform.column(st), CapturedSceneTransform.offset(st));
  }
  static reflected(s: TransformSnapshot): boolean {
    const st = CapturedSceneTransform.storage(s);
    return isReflectedTransform(
      CapturedSceneTransform.column(st),
      CapturedSceneTransform.offset(st),
    );
  }
}
export class ScenePoseWriter {
  capture(source: ArrayLike<number>, offset = 0): CapturedSceneTransform {
    const buf = new Float32Array(16);
    copyScenePose(buf, 0, source, offset);
    return new CapturedSceneTransform(buf, 0);
  }
  clear(): void {}
}
export const RENDERABLE_SOURCE_COMPONENTS = [
  ChildOf,
  Cloth,
  Flesh,
  GlyphText,
  MeshFilter,
  MeshRenderer,
  Instances,
  Skin,
  Layer,
  Visibility,
  MorphWeights,
  Points,
  Lines,
  SortKey,
  Mobility,
  ShadowParticipation,
] as const;
export function renderSourceComponents(world: World) {
  const skin = (world.components.resolve(Skin.name) as typeof Skin | undefined) ?? Skin;
  const base = RENDERABLE_SOURCE_COMPONENTS.map((component) =>
    component === Skin ? skin : component,
  );
  const ext = getRegisteredRenderWorldExtensionComponents();
  if (ext.length === 0) return base;
  return [
    ...base,
    ...ext.map((component) => world.components.resolve(component.name) ?? component),
  ];
}
export type { MaterialSnapshot, RenderableSnapshot };
export interface MaterialResourceLike {
  readonly snapshot: MaterialSnapshot;
}
export interface ExtractContextOptions {
  readonly assets?: AssetRegistry | undefined;
  readonly materialContext?: MaterialCookRasterContext | undefined;
  readonly materialProgramDemand?: SourceMaterialProgramDemand | undefined;
  readonly materialSnapshotContexts?: MaterialSnapshotContexts | undefined;
  readonly cull?: 'self' | 'none' | 'cameras' | undefined;
  readonly retainHidden?: boolean | undefined;
  readonly [key: string]: unknown;
}
export interface PreparedExtractContext {
  readonly assets?: AssetRegistry | undefined;
  readonly materialContext?: MaterialCookRasterContext | undefined;
  readonly materialProgramDemand?: SourceMaterialProgramDemand | undefined;
  readonly materialSnapshotContexts: MaterialSnapshotContexts;
  readonly cull: 'self' | 'none' | 'cameras';
  readonly retainHidden: boolean;
  readonly visibility?: VisibilitySnapshot | undefined;
  readonly instanceCollections?: unknown;
}
/** Monotone sampled-texture thresholds matching `VARIANT_PERMUTATION_RULES` (21 <= 23 <= 24). */
export const MATERIAL_SHADER_PROJECTOR_MIN_SAMPLED_TEXTURES = 21;
export const MATERIAL_SHADER_EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES = 23;
export const MATERIAL_SHADER_ATMOSPHERE_MIN_SAMPLED_TEXTURES = 24;

const ownedContextKeys = new WeakMap<MaterialCookRasterContext, string>();
export function renderMaterialContextKey(context: MaterialCookRasterContext): string {
  return ownedContextKeys.get(context) ?? materialProgramContextKey(context);
}
export function renderMaterialContext(
  caps: Pick<RhiCaps, 'backendKind' | 'storageBuffer'>,
  limits?: Readonly<{ maxSampledTexturesPerShaderStage?: number }>,
  visibleSurface = false,
): { readonly materialContext?: MaterialCookRasterContext } {
  const backend: MaterialCookRasterContext['backend'] =
    caps.backendKind === 'null'
      ? 'webgpu'
      : caps.backendKind === 'wgpu-webgl2'
        ? 'webgl2'
        : (caps.backendKind as MaterialCookRasterContext['backend']);
  const maxTex = limits?.maxSampledTexturesPerShaderStage;
  const capability: MaterialCookRasterContext['capability'] = !caps.storageBuffer
    ? 'uniform-fallback'
    : maxTex === undefined || maxTex >= MATERIAL_SHADER_ATMOSPHERE_MIN_SAMPLED_TEXTURES
      ? 'storage-buffer-atmosphere'
      : maxTex >= MATERIAL_SHADER_EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES
        ? 'storage-buffer'
        : maxTex >= MATERIAL_SHADER_PROJECTOR_MIN_SAMPLED_TEXTURES
          ? 'storage-buffer-projector'
          : 'storage-buffer-minimum';
  const materialContext = Object.freeze<MaterialCookRasterContext>({
    backend,
    capability,
    pipeline: 'forward',
    geometry: 'mesh',
    pass: 'forward',
    profile: 'forgeax-material-wgsl-v1',
    toolchain: 'naga-oil',
    instrumentation: 'none',
    ...(visibleSurface ? { visibleSurface: true } : {}),
  });
  ownedContextKeys.set(materialContext, materialProgramContextKey(materialContext));
  return Object.freeze({ materialContext });
}
export function prepareExtractContext(
  _world: World,
  options: ExtractContextOptions = {},
): PreparedExtractContext {
  return {
    materialContext: options.materialContext,
    materialProgramDemand: options.materialProgramDemand,
    assets: options.assets,
    materialSnapshotContexts: options.materialSnapshotContexts ?? new Map(),
    cull: options.cull ?? 'self',
    retainHidden: options.retainHidden ?? false,
  };
}
export function prepareSourceMeshPrograms(
  _world: World,
  _options: Pick<ExtractContextOptions, 'assets' | 'materialContext' | 'materialProgramDemand'>,
): void {}
export function captureMeshPipelinePreparation(input: {
  readonly world: World;
  readonly entity: number;
  readonly meshHandle: AssetHandle<'mesh'>;
  readonly mesh: MeshAsset;
  readonly assets: AssetRegistry;
  readonly capabilities: RhiCaps;
  readonly limits?: Parameters<typeof renderMaterialContext>[1];
  readonly materialProgramDemand?: SourceMaterialProgramDemand | undefined;
}): Result<MeshPipelinePreparation, DynamicGeometryError> {
  const ent = input.entity as EntityHandle;
  if (!input.world.hasComponent(ent, MeshRenderer) || !input.world.hasComponent(ent, MeshFilter)) {
    return err(
      new DynamicGeometryError(
        'dynamic-geometry-invalid',
        'the candidate has a complete mesh material projection',
        'prepare the real entity after its materials are available',
      ),
    );
  }
  // The source host guards this exact binding until the physical release
  // fence. A rigid snapshot cannot describe a moving palette mesh.
  const skinBinding = readCandidateSkinBinding(input.world, input.entity, input.mesh);
  if (skinBinding === false) {
    return err(
      new DynamicGeometryError(
        'dynamic-geometry-invalid',
        'the candidate has a live skeleton, joints and compatible skin attributes',
        'prepare again with a complete palette and finite joint transforms',
      ),
    );
  }
  const mr = input.world.get(ent, MeshRenderer);
  const matHandles =
    mr.ok && mr.value.materials.length > 0 ? Array.from(mr.value.materials, (v) => Number(v)) : [0];
  const records = runtimeAssets(input.assets);
  const programs: MeshPipelinePreparation['programs'][number][] = [];
  const seenKeys = new Set<string>();
  const tryCap = (key: string | undefined) => {
    if (!key || key.startsWith('forgeax::') || seenKeys.has(key)) return;
    seenKeys.add(key);
    try {
      const cp = capturePublicationProgram(input.assets, key);
      programs.push(cp);
      for (const vr of cp.shader.variantReferences ?? []) tryCap(vr.identifier);
    } catch {
      // built-in or unregistered shader module
    }
  };
  for (const h of matHandles) {
    if (!(h > 0)) continue;
    const stored = records.resolveAsset(h);
    if (!stored.ok || stored.value.kind !== 'material') continue;
    const mat = stored.value as import('@forgeax/engine-types').MaterialAsset;
    const proj = input.assets.getMaterialProjectionForPayload(mat);
    for (const pass of proj?.passes ?? []) {
      for (const prog of pass.programs) tryCap(prog.specializationKey);
    }
    if (mat.surface?.module) tryCap(mat.surface.module);
    for (const ps of mat.passes ?? []) tryCap(ps.program?.module);
  }
  const matCache = new Map<number, MaterialResource>();
  const materials = matHandles.map((h, i) => ({
    id: i + 1,
    value: buildInactiveMaterialResource(h, input.assets, matCache).snapshot,
  }));
  return ok({
    entity: Number(input.entity),
    programs,
    template: {
      snapshot: {
        assetHandle: Number(input.meshHandle),
        ...(skinBinding === undefined ? {} : { skinBinding }),
        material: 1,
        materials: materials.map((m) => m.id),
      } as never,
      dispatch: [],
    },
    materials,
  } as unknown as MeshPipelinePreparation);
}
type MeshSourcePreparationReasonU0 = 'stale-input' | 'duplicate-member';
type MeshSourcePreparationReasonU1 = 'missing-member' | 'enabled-member';
type MeshSourcePreparationReasonU2 = 'missing-transform' | 'source-rejected';
type MeshSourcePreparationReasonU3 = 'roster-mismatch' | 'unsupported-component';
export type MeshSourcePreparationReason =
  | MeshSourcePreparationReasonU0
  | MeshSourcePreparationReasonU1
  | MeshSourcePreparationReasonU2
  | MeshSourcePreparationReasonU3
  | 'author-disabled-outside-roster';
export class MeshSourcePreparationError extends Error {
  readonly code = 'mesh-source-preparation-invalid' as const;
  constructor(
    readonly detail: {
      readonly reason: MeshSourcePreparationReason;
      readonly entity: EntityHandle;
    },
  ) {
    super(`Mesh source preparation rejected: ${detail.reason}`);
    this.name = 'MeshSourcePreparationError';
  }
}
export interface PreparedMeshSource {
  readonly world: World;
  readonly renderables: readonly RenderableSnapshot[];
  readonly dispatch: readonly DispatchEntry[];
  readonly hiddenEntities: ReadonlySet<EntityHandle>;
  readonly materialSnapshots: MaterialSnapshotContexts;
  readonly isCurrent: () => boolean;
}
export interface MeshSourcePreparation {
  readonly members: readonly EntityHandle[];
  readonly authorDisabled: ReadonlySet<EntityHandle>;
  readonly isCurrent: () => boolean;
  readonly roster?: SceneRosterObservation;
}
export function meshSourceComponents(world: World) {
  return [...renderSourceComponents(world), Transform];
}
function reject(reason: MeshSourcePreparationReason, entity: EntityHandle) {
  return err(new MeshSourcePreparationError({ reason, entity }));
}
function validateMember(
  world: World,
  entity: EntityHandle,
): MeshSourcePreparationReason | undefined {
  if (world[worldRead].getFieldValue(entity, Entity, 'self') !== entity) return 'missing-member';
  if (!world.hasComponent(entity, Disabled)) return 'enabled-member';
  const skin = (world.components.resolve(Skin.name) as typeof Skin | undefined) ?? Skin;
  const ext = getRegisteredRenderWorldExtensionComponents();
  if (
    [skin, MorphWeights, CapsuleShadow, Lines, Points, GlyphText, ...ext].some((c) => {
      const resolved = world.components.resolve(c.name) ?? c;
      return world.hasComponent(entity, resolved);
    })
  ) {
    return 'unsupported-component';
  }
  if (
    world.hasComponent(entity, MeshRenderer) &&
    (!world.hasComponent(entity, Transform) || !world.hasComponent(entity, GlobalTransform))
  ) {
    return 'missing-transform';
  }
  return undefined;
}
const DEFAULT_STANDARD_PASSES = [...(Materials.standard({ baseColor: [1, 1, 1, 1] }).passes ?? [])];

function scanInactiveMaterialBindings(
  h: number,
  rev: number,
  values: Readonly<Record<string, unknown>>,
  versionOf: (dep: number) => number,
) {
  const depRevs = new Map<number, number>([[h, rev]]);
  const texHandles = new Map<string, number>();
  const sampHandles = new Map<string, number>();
  const addDep = (dep: number) => {
    if (dep > 0 && !depRevs.has(dep)) depRevs.set(dep, versionOf(dep));
  };
  for (const [k, v] of Object.entries(values)) {
    if (v === null || typeof v !== 'object') continue;
    const rec = v as Readonly<Record<string, unknown>>;
    if (typeof rec.texture === 'number' && rec.texture > 0) {
      texHandles.set(k, rec.texture);
      addDep(rec.texture);
    }
    if (typeof rec.sampler === 'number' && rec.sampler > 0) {
      sampHandles.set(k, rec.sampler);
      addDep(rec.sampler);
    }
  }
  return { depRevs, texHandles, sampHandles };
}

const KNOWN_TEX_KEYS = [
  'baseColorTexture',
  'metallicRoughnessTexture',
  'normalTexture',
  'emissiveTexture',
  'occlusionTexture',
] as const;

function classifyInactivePassKind(name: string): 'forward' | 'shadow' | 'depth' {
  if (/shadow/i.test(name)) return 'shadow';
  if (/depth/i.test(name)) return 'depth';
  return 'forward';
}

function extractInactiveMaterialPrograms(
  mat: import('@forgeax/engine-types').MaterialRootAsset,
  assets: AssetRegistry | undefined,
  materialContext: MaterialCookRasterContext | undefined,
): {
  readonly materialProgramKeys?: Readonly<Record<string, string>>;
  readonly materialSceneIndexProgramKeys?: Readonly<
    Record<
      string,
      { readonly pass: 'forward' | 'shadow' | 'depth'; readonly specializationKey: string }
    >
  >;
  readonly materialShaderId?: string;
} {
  if (!assets) return {};
  const proj = assets.getMaterialProjectionForPayload(
    mat as unknown as import('@forgeax/engine-types').MaterialAsset,
  );
  const programKeys: Record<string, string> = {};
  const extraKeys: Record<
    string,
    { readonly pass: 'forward' | 'shadow' | 'depth'; readonly specializationKey: string }
  > = {};
  if (proj === undefined) return {};
  let idx = 0;
  for (const pass of proj.passes) {
    if (materialContext !== undefined) {
      try {
        const ctxPass = classifyInactivePassKind(pass.name);
        const sel = findMaterialPassProgram(
          proj,
          pass.name,
          { ...materialContext, pass: ctxPass },
          'direct',
          false,
        );
        if (sel?.specializationKey) programKeys[pass.name] = sel.specializationKey;
      } catch {}
    }
    for (const prog of pass.programs) {
      if (!prog.specializationKey || prog.specializationKey.startsWith('forgeax::')) continue;
      if (programKeys[pass.name] === undefined) programKeys[pass.name] = prog.specializationKey;
      const pKind = classifyInactivePassKind(pass.name);
      extraKeys[`p${idx++}`] = { pass: pKind, specializationKey: prog.specializationKey };
    }
  }
  const primaryPass = (mat.passes ?? [])[0];
  const shaderId =
    (primaryPass ? programKeys[primaryPass.name] : undefined) ??
    runtimeMaterialShaderId(primaryPass?.program?.module, primaryPass?.name);
  return {
    ...(Object.keys(programKeys).length > 0
      ? { materialProgramKeys: Object.freeze(programKeys) }
      : {}),
    ...(Object.keys(extraKeys).length > 0
      ? { materialSceneIndexProgramKeys: Object.freeze(extraKeys) }
      : {}),
    ...(shaderId !== undefined ? { materialShaderId: shaderId } : {}),
  };
}

function buildAuthoredInactiveSnapshot(
  h: number,
  mat: import('@forgeax/engine-types').MaterialRootAsset,
  records: ReturnType<typeof runtimeAssets>,
  assets?: AssetRegistry | undefined,
  materialContext?: MaterialCookRasterContext | undefined,
): MaterialSnapshot {
  const values = (mat.values ?? {}) as Readonly<Record<string, unknown>>;
  const rootRev = records.version(h);
  const rev = rootRev.ok ? rootRev.value : 0;
  const { depRevs, texHandles, sampHandles } = scanInactiveMaterialBindings(
    h,
    rev,
    values,
    (dep) => {
      const vr = records.version(dep);
      return vr.ok ? vr.value : 0;
    },
  );
  const rawBase = values.baseColor;
  const baseColor =
    Array.isArray(rawBase) || ArrayBuffer.isView(rawBase)
      ? new Float32Array(rawBase as ArrayLike<number>)
      : new Float32Array([1, 1, 1, 1]);
  const namedTex: Record<string, number> = {};
  for (const key of KNOWN_TEX_KEYS) {
    const th = texHandles.get(key);
    if (th !== undefined) namedTex[key] = th;
  }
  return ownDetachedMaterialSnapshot({
    materialHandle: h,
    passes: Array.isArray(mat.passes) ? [...mat.passes] : [...DEFAULT_STANDARD_PASSES],
    baseColor,
    roughness:
      typeof values.roughness === 'number' && Number.isFinite(values.roughness)
        ? values.roughness
        : 1,
    metallic:
      typeof values.metallic === 'number' && Number.isFinite(values.metallic) ? values.metallic : 0,
    paramSnapshot: values,
    ...extractInactiveMaterialPrograms(mat, assets, materialContext),
    ...(materialContext === undefined
      ? {}
      : { materialContext: { geometry: materialContext.geometry, vertexColor: false } }),
    ...namedTex,
    ...(texHandles.size > 0 ? { textureHandles: texHandles } : {}),
    ...(sampHandles.size > 0 ? { samplerHandles: sampHandles } : {}),
    sourceAssets: {
      root: h,
      revision: rev,
      assets: [...depRevs.entries()].map(([handle, revision]) => ({ handle, revision })),
    },
  } as unknown as MaterialSnapshot);
}

function buildInactiveMaterialResource(
  h: number,
  assets: AssetRegistry | undefined,
  cache: Map<number, MaterialResource>,
  materialContext?: MaterialCookRasterContext | undefined,
): MaterialResource {
  const hit = cache.get(h);
  if (hit !== undefined) return hit;
  const records = assets === undefined ? undefined : runtimeAssets(assets);
  const stored = h > 0 && records !== undefined ? records.resolveAsset(h) : undefined;
  const snapshot =
    records !== undefined && stored?.ok && stored.value.kind === 'material'
      ? buildAuthoredInactiveSnapshot(
          h,
          stored.value as import('@forgeax/engine-types').MaterialRootAsset,
          records,
          assets,
          materialContext,
        )
      : ownDetachedMaterialSnapshot({
          ...(h > 0 ? { materialHandle: h } : {}),
          passes: [...DEFAULT_STANDARD_PASSES],
          baseColor: new Float32Array([1, 1, 1, 1]),
          roughness: 1,
          metallic: 0,
        } as unknown as MaterialSnapshot);
  const resource = MaterialResource.from(snapshot);
  cache.set(h, resource);
  return resource;
}

function extractInactiveMemberRow(
  world: World,
  ctx: PreparedExtractContext,
  entity: EntityHandle,
  matCache: Map<number, MaterialResource>,
) {
  const mf = world.get(entity, MeshFilter),
    mr = world.get(entity, MeshRenderer);
  const gt = world.get(entity, GlobalTransform);
  if (!mf.ok || !mr.ok || !gt.ok || !(Number(mf.value.assetHandle) > 0)) {
    throw new MeshSourcePreparationError({ reason: 'source-rejected', entity });
  }
  const assets = ctx.assets ?? (world.assets as unknown as AssetRegistry | undefined);
  const matHandles =
    mr.value.materials.length > 0 ? Array.from(mr.value.materials, (v) => Number(v)) : [0];
  const matResources = matHandles.map((h) =>
    buildInactiveMaterialResource(h, assets, matCache, ctx.materialContext),
  );
  const inst = world.hasComponent(entity, Instances) ? world.get(entity, Instances) : undefined;
  const instances =
    inst?.ok && inst.value.transforms instanceof Float32Array
      ? {
          transforms: inst.value.transforms.slice(),
          instanceCount: Math.floor(inst.value.transforms.length / 16),
          ...(inst.value.colors.length > 0 ? { colors: inst.value.colors.slice() } : {}),
          ...(inst.value.numCustomDataFloats > 0
            ? { numCustomDataFloats: inst.value.numCustomDataFloats }
            : {}),
          ...(inst.value.customData.length > 0
            ? { customData: inst.value.customData.slice() }
            : {}),
          ...(inst.value.randomSeed > 0 ? { randomSeed: inst.value.randomSeed } : {}),
        }
      : undefined;
  const row: RenderableSnapshot = {
    entityKey: Number(entity),
    assetHandle: Number(mf.value.assetHandle),
    transform: new CapturedSceneTransform(gt.value.world, 0),
    material: matResources[0] as RenderableSnapshot['material'],
    materials: matResources,
    ...(instances !== undefined ? { instances } : {}),
  } as unknown as RenderableSnapshot;
  return {
    renderables: [row],
    dispatch: [{ entityIndex: 0, renderableIndex: 0 }] as DispatchEntry[],
    hidden: ctx.visibility?.effective(entity) === 'hidden',
  };
}
function stepPreparedMember(
  world: World,
  entity: EntityHandle,
  input: MeshSourcePreparation,
  roster: MeshSourcePreparation['roster'],
  seen: Set<EntityHandle>,
  candidateContext: PreparedExtractContext,
  matCache: Map<number, MaterialResource>,
  renderables: RenderableSnapshot[],
  dispatch: DispatchEntry[],
  hiddenEntities: Set<EntityHandle>,
): MeshSourcePreparationReason | undefined {
  if (
    roster !== undefined &&
    (roster.members[seen.size] !== entity ||
      roster.isAuthorDisabled(entity) !== input.authorDisabled.has(entity))
  ) {
    return 'roster-mismatch';
  }
  if (seen.has(entity)) return 'duplicate-member';
  seen.add(entity);
  const invalid = validateMember(world, entity);
  if (invalid !== undefined) return invalid;
  if (!input.authorDisabled.has(entity) && world.hasComponent(entity, MeshRenderer)) {
    const member = extractInactiveMemberRow(world, candidateContext, entity, matCache);
    const offset = renderables.length;
    if (member.renderables[0]) renderables.push(member.renderables[0]);
    for (const entry of member.dispatch)
      dispatch.push({ ...entry, renderableIndex: entry.renderableIndex + offset });
    if (member.hidden) hiddenEntities.add(entity);
  }
  return undefined;
}
function rosterHeaderMismatched(
  world: World,
  roster: MeshSourcePreparation['roster'],
  memberCount: number,
): boolean {
  return (
    roster !== undefined &&
    (roster.world !== world || roster.active || roster.members.length !== memberCount)
  );
}
function guardsStillCurrent(
  context: PreparedExtractContext,
  materialContext: PreparedExtractContext['materialContext'],
  contextKey: string | undefined,
  roster: MeshSourcePreparation['roster'],
  poses: SceneSourceGuard | undefined,
): boolean {
  return (
    context.materialContext === materialContext &&
    (materialContext === undefined || renderMaterialContextKey(materialContext) === contextKey) &&
    (roster === undefined || roster.isCurrent()) &&
    (poses === undefined || poses.isCurrent())
  );
}
function checkDisabledEntry(
  entity: EntityHandle,
  isCurrent: () => boolean,
  seen: ReadonlySet<EntityHandle>,
): MeshSourcePreparationReason | undefined {
  if (!isCurrent()) return 'stale-input';
  return seen.has(entity) ? undefined : 'author-disabled-outside-roster';
}
export function* prepareMeshSourceSteps(
  world: World,
  context: PreparedExtractContext,
  input: MeshSourcePreparation,
): Generator<void, Result<PreparedMeshSource, Error>> {
  let valid = true,
    poses: SceneSourceGuard | undefined;
  const roster = input.roster,
    checkSource = input.isCurrent;
  const materialContext = context.materialContext;
  const contextKey =
    materialContext === undefined ? undefined : renderMaterialContextKey(materialContext);
  const isCurrent = () => {
    valid =
      valid &&
      world.execution.health === 'healthy' &&
      checkSource.call(input) &&
      guardsStillCurrent(context, materialContext, contextKey, roster, poses);
    return valid;
  };
  try {
    if (roster !== undefined) {
      assertSceneRosterObservation(roster, meshSourceComponents(world));
      poses = captureSceneSourceGuard(world, roster.members, [GlobalTransform]).unwrap();
    }
    if (!isCurrent()) return reject('stale-input', input.members[0] ?? (0 as EntityHandle));
    if (rosterHeaderMismatched(world, roster, input.members.length)) {
      return reject('roster-mismatch', input.members[0] ?? (0 as EntityHandle));
    }
    const candidateContext: PreparedExtractContext = {
      ...context,
      materialSnapshotContexts: new Map(),
      visibility: resolveVisibility(world),
    };
    const renderables: RenderableSnapshot[] = [],
      dispatch: DispatchEntry[] = [];
    const seen = new Set<EntityHandle>(),
      hiddenEntities = new Set<EntityHandle>(),
      matCache = new Map<number, MaterialResource>();
    for (const entity of input.members) {
      if (!isCurrent()) return reject('stale-input', entity);
      const reason = stepPreparedMember(
        world,
        entity,
        input,
        roster,
        seen,
        candidateContext,
        matCache,
        renderables,
        dispatch,
        hiddenEntities,
      );
      if (reason !== undefined) return reject(reason, entity);
      if (!isCurrent()) return reject('stale-input', entity);
      yield;
    }
    for (const entity of input.authorDisabled) {
      const bad = checkDisabledEntry(entity, isCurrent, seen);
      if (bad) return reject(bad, entity);
      yield;
    }
    if (roster && seen.size !== roster.members.length) {
      return reject('roster-mismatch', input.members[0] ?? (0 as EntityHandle));
    }
    if (!isCurrent()) return reject('stale-input', input.members[0] ?? (0 as EntityHandle));
    return ok(
      Object.freeze({
        world,
        renderables: Object.freeze(renderables),
        dispatch: Object.freeze(dispatch),
        hiddenEntities,
        materialSnapshots: candidateContext.materialSnapshotContexts,
        isCurrent,
      }),
    );
  } catch (error) {
    if (error instanceof Error) return err(error);
    throw error;
  }
}
export class LocalMeshSource implements MeshSourceStageInput {
  private stopGuard: SceneSourceGuard | undefined;
  private stopMembers: Iterator<EntityHandle> | undefined;
  private stopCandidate: EntityHandle | undefined;
  constructor(
    private observation: SceneRosterObservation,
    private readonly context: () => PreparedExtractContext,
  ) {
    if (observation.active) throw new StagedMeshSourceError({ reason: 'source' });
    this.assertCurrent();
  }
  get namespace() {
    return this.observation.world;
  }
  get members() {
    return this.observation.members;
  }
  get version() {
    return this.observation;
  }
  assertCurrent(): void {
    assertSceneRosterObservation(this.observation, meshSourceComponents(this.observation.world));
  }
  isCurrent(): boolean {
    return this.observation.isCurrent();
  }
  extract(current: () => boolean) {
    const r = this.observation;
    return prepareMeshSourceSteps(r.world, this.context(), {
      members: r.members,
      authorDisabled: new Set(r.members.filter(r.isAuthorDisabled)),
      roster: r,
      isCurrent: current,
    });
  }
  advance(next: SceneRosterObservation): void {
    const prev = this.observation;
    if (
      !isSceneRosterObservation(next) ||
      next.members !== prev.members ||
      next.world !== prev.world ||
      (next !== prev && (next.generation !== prev.generation + 1 || next.active === prev.active))
    ) {
      throw new StagedMeshSourceError({ reason: 'successor' });
    }
    assertSceneRosterObservation(next, meshSourceComponents(next.world));
    this.observation = next;
  }
  stopped(): boolean {
    const world = this.namespace;
    if (world.execution.health === 'poisoned') return true;
    const live = (e: EntityHandle) => world[worldRead].getFieldValue(e, Entity, 'self') === e;
    if (this.stopGuard === undefined) {
      this.stopGuard = captureSceneSourceGuard(world, this.members.filter(live), [
        Disabled,
      ]).unwrap();
      this.stopMembers = this.members[Symbol.iterator]();
    }
    if (!this.stopGuard.isCurrent()) {
      this.dispose();
      return false;
    }
    this.stopCandidate ??= this.stopMembers?.next().value;
    const ent = this.stopCandidate;
    if (ent === undefined) return true;
    if (live(ent) && !world.hasComponent(ent, Disabled))
      throw new StagedMeshSourceError({ reason: 'source' });
    this.stopCandidate = undefined;
    return false;
  }
  dispose(): void {
    this.stopGuard?.dispose();
    this.stopGuard = this.stopMembers = this.stopCandidate = undefined;
  }
}
type StagedMeshSourceFailureU0 = 'source' | 'session' | 'collision' | 'material';
type StagedMeshSourceFailureU1 = 'instances' | 'successor' | 'busy' | 'closed';
type StagedMeshSourceFailureU2 = 'native-bridge-unavailable' | 'view-obsolete';
export type StagedMeshSourceFailure =
  | StagedMeshSourceFailureU0
  | StagedMeshSourceFailureU1
  | StagedMeshSourceFailureU2;
export class StagedMeshSourceError extends Error {
  readonly code = 'staged-mesh-source-invalid' as const;
  override readonly name = 'StagedMeshSourceError';
  constructor(
    readonly detail: { readonly reason: StagedMeshSourceFailure },
    cause?: unknown,
  ) {
    super(`Staged mesh source: ${detail.reason}`, cause === undefined ? undefined : { cause });
  }
}
export type StagedMeshSourceStatus = Readonly<
  Record<'members' | 'admitted' | 'reserved', number>
> & {
  readonly phase:
    | 'extracting'
    | 'reserving-rows'
    | 'preparing-resources'
    | 'admitting'
    | 'resident-input'
    | 'failed'
    | 'retiring'
    | 'retired';
  readonly resources?: Readonly<{
    readonly phase?: string | undefined;
    readonly [key: string]: unknown;
  }>;
  readonly pending?: Promise<void> | undefined;
};
export interface StagedMeshSource {
  readonly group: unknown;
  readonly hasRasterRows: boolean;
  step(): Result<StagedMeshSourceStatus, StagedMeshSourceError>;
  acceptSource(next: SceneRosterObservation): Result<void, StagedMeshSourceError>;
  setActive(active: boolean): Result<void, StagedMeshSourceError>;
  isCurrent(): boolean;
  retireStep(): Result<StagedMeshSourceStatus, StagedMeshSourceError>;
  inspect(): StagedMeshSourceStatus;
}
export interface MeshSourceStageInput {
  readonly members: readonly number[];
  readonly namespace: object;
  readonly version: object;
  assertCurrent(): void;
  isCurrent(): boolean;
  extract(
    current: () => boolean,
  ): Generator<
    void,
    Result<Pick<PreparedMeshSource, 'renderables' | 'materialSnapshots' | 'isCurrent'>, Error>
  >;
  stopped(): boolean;
  dispose(): void;
}
export type MeshSourceContent = Pick<
  AssetContentLease,
  'handles' | 'read' | 'version' | 'matchesCurrent'
>;
export interface PublishedLevelMeshInput {
  readonly members: readonly number[];
  readonly chunks: readonly (readonly RenderableSnapshot[])[];
  readonly content: MeshSourceContent;
  isCurrent(): boolean;
}
type Overrides = readonly (MaterialResource | undefined)[];
const EMPTY_OVERRIDES: Overrides = Object.freeze([]);
export function captureMaterialOverrides(values: Overrides): Overrides {
  let end = values.length;
  while (end > 0 && values[end - 1] === undefined) end--;
  return end === 0 ? EMPTY_OVERRIDES : Object.freeze(values.slice(0, end));
}
