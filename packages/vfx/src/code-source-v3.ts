import { type AssetHandle, err, ok, type Result, WGSL_NUMERIC_LAYOUT } from '@forgeax/engine-types';
import type {
  ParticleCodeSourceError,
  ParticleEmitterSourceBase,
  ParticleRendererOverflowPolicy,
  ParticleSoftParticleSource,
  ParticleTextureSheetSource,
} from './code-source.js';
import { type VfxValue, type VfxValueType, vfxValueMatches } from './effect-contract.js';
import { type VfxForceField, validateVfxForceFields } from './force-fields.js';
import {
  type GpuSlotAllocatorSource,
  parseGpuSlotAllocatorSource,
} from './gpu-slot-allocator-source';
import { isParticleCoreAttribute, type VfxParticleCoreAttribute } from './particle-layout.js';
import {
  IDENTIFIER_PATTERN,
  isFiniteF32,
  isFiniteVec,
  isNonEmptyText,
  isNonNegInt,
  isOrderedNonNegPair,
  isPosInt,
  isRecord,
  unknownField,
} from './validation.js';

/** Renderer sorting modes in Program v3. Segment topology order is unaffected. */
const PARTICLE_RENDERER_SORTING_MODES_V3 = Object.freeze([
  'none',
  'view-depth',
  'view-distance',
  'custom-ascending',
  'custom-descending',
] as const);

export type ParticleRendererSortingV3 = (typeof PARTICLE_RENDERER_SORTING_MODES_V3)[number];

export function isParticleRendererSortingV3(value: unknown): value is ParticleRendererSortingV3 {
  return (PARTICLE_RENDERER_SORTING_MODES_V3 as readonly unknown[]).includes(value);
}

export type ParticleAttributeRef =
  | { readonly source: 'core'; readonly name: VfxParticleCoreAttribute }
  | { readonly source: 'custom'; readonly name: string };

export interface ParticleWaterGridCriterionSource {
  readonly range: readonly [number, number];
  readonly multiplier: number;
}

/** Bounded GPU cell scan appended to the ordinary particle spawn lifecycle. */
export interface ParticleWaterGridEmissionSource {
  /** Maximum cells examined in one dispatch; accepted Water domains may be smaller, never larger. */
  readonly scanCellCapacity: number;
  /** Independent authored cap for GPU-appended cell emissions per frame. */
  readonly maxParticlesPerFrame: number;
  readonly minimumWaterDepthM: number;
  readonly minimumEmissionAmount: number;
  readonly globalEmissionMultiplier: number;
  readonly maximumEmissionPerCell: number;
  readonly criteria: Readonly<{
    readonly curvature: ParticleWaterGridCriterionSource;
    readonly vorticity: ParticleWaterGridCriterionSource;
    readonly flowSpeed: ParticleWaterGridCriterionSource;
    readonly velocityOffsetDepthDifference: ParticleWaterGridCriterionSource;
  }>;
  readonly depthRestrictionRangeM: readonly [number, number];
  readonly speedRestrictionRangeMPerSec: readonly [number, number];
  /** Engine-authored particle motion and sampled lifetime curves for this route. */
  readonly particle: Readonly<{
    readonly normalSpeedMPerSec: number;
    readonly randomSpeedMPerSec: number;
    readonly accelerationMPerSec2: readonly [number, number, number];
    readonly lifetimeSeconds: number;
    readonly initialSizeRangeM: readonly [number, number];
    /** Retained independently from the initial-size range; 1 is UE's serialized 100%. */
    readonly uniformSizeMultiplier: number;
    readonly alphaCurveSamples: readonly number[];
    readonly sizeCurveSamples: readonly number[];
  }>;
}

/**
 * Renderer fields with a concrete Program v3 projection. Keep this union
 * execution-backed; renderer.materialInputs is the separate material bridge.
 */
export type ParticleRendererSemantic =
  | 'position'
  | 'color'
  | 'size'
  | 'rotation'
  | 'subImage'
  | 'age'
  | 'sort'
  | 'orientation'
  | 'scale'
  | 'visibility'
  | 'width'
  | 'taper'
  | 'endpoint';

export type ParticleRendererSemanticMap = Readonly<
  Partial<Record<ParticleRendererSemantic, ParticleAttributeRef>>
>;

export interface ParticleRendererSourceV3Base {
  readonly material: string | AssetHandle<'material'>;
  readonly enabled?: boolean;
  readonly capacity?: number;
  readonly overflow?: ParticleRendererOverflowPolicy;
  readonly width?: number;
  readonly attributes?: ParticleRendererSemanticMap;
  /** Names must match the cooked MaterialShaderArtifact particleInputs declaration. */
  readonly materialInputs?: readonly string[];
  /** Opt-in R8 Niagara translucent-water sphere material contract. */
  readonly shading?: { readonly kind: 'translucent-water-sphere' };
}

export type ParticleRendererSourceV3 =
  | (ParticleRendererSourceV3Base & {
      readonly kind: 'billboard';
      readonly blend?: 'additive' | 'alpha' | 'opaque-cutout';
      readonly textureSheet?: ParticleTextureSheetSource;
      readonly pivot?: readonly [number, number];
      readonly softParticle?: ParticleSoftParticleSource;
      readonly sorting?: ParticleRendererSortingV3;
    })
  | (ParticleRendererSourceV3Base & {
      readonly kind: 'mesh';
      readonly sorting?: ParticleRendererSortingV3;
      /** A cooked GUID, or the MeshFilter on this Player's entity. */
      readonly mesh: string | AssetHandle<'mesh'> | { readonly source: 'player' };
      readonly submesh?: number;
      readonly lighting?: 'unlit' | 'standard';
      readonly castShadows?: boolean;
      readonly receiveShadows?: boolean;
    })
  | (ParticleRendererSourceV3Base & {
      readonly kind: 'ribbon';
      readonly stripKey: 'alive-index';
      readonly capacity: number;
      readonly twist?: number;
      readonly facing?: 'camera' | 'velocity' | 'custom';
    })
  | (ParticleRendererSourceV3Base & {
      readonly kind: 'trail';
      readonly historyLength: number;
      readonly capacity: number;
      readonly taper?: number;
    })
  | (ParticleRendererSourceV3Base & {
      readonly kind: 'beam';
      readonly endpointField: 'velocity';
      readonly capacity: number;
      readonly taper?: number;
    });

/** Strip renderers (ribbon/trail/beam) own a topology buffer sized by their required capacity. */
export type ParticleTopologyRendererSourceV3 = Extract<
  ParticleRendererSourceV3,
  { readonly capacity: number }
>;

export function isParticleTopologyRenderer(
  renderer: ParticleRendererSourceV3,
): renderer is ParticleTopologyRendererSourceV3 {
  return renderer.kind === 'ribbon' || renderer.kind === 'trail' || renderer.kind === 'beam';
}

/** The structural emitter with its renderers refined to the v3 renderer vocabulary. */
export interface ParticleEmitterSourceV3 extends ParticleEmitterSourceBase {
  readonly pool?: GpuSlotAllocatorSource;
  readonly renderers: readonly ParticleRendererSourceV3[];
  readonly waterGridEmission?: ParticleWaterGridEmissionSource;
  readonly forceFields?: readonly VfxForceField[];
}

/** One effect-declared, per-Player overridable parameter (typed uniform field). */
export interface ParticleEffectParameterSourceV3 {
  readonly type: VfxValueType;
  /** Value used when a Player does not override it; zero when omitted. */
  readonly default?: VfxValue;
}

export interface ParticleEffectSourceV3 {
  readonly schemaVersion: 3;
  /**
   * Typed user parameters, readable in every emitter's `.vfx.wgsl` through
   * `vfx_parameters().<name>` and overridable per `ParticleEffectPlayer`.
   * The compiler synthesizes the `VfxParameters` struct from this table.
   */
  readonly parameters?: Readonly<Record<string, ParticleEffectParameterSourceV3>>;
  readonly emitters: readonly ParticleEmitterSourceV3[];
}

/** Parameter names are WGSL identifiers outside the reserved `forgeax_` namespace. */
export const VFX_PARAMETER_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
export const VFX_PARAMETER_MAX = 32;

const normalizeParameterType = (type: string): string =>
  /^vec[234]$/.test(type) ? `${type}<f32>` : type;

const fail = (path: string, expected: string): Result<never, ParticleCodeSourceError> =>
  err({
    code: 'vfx-source-invalid',
    expected,
    hint: `repair ${path} and recook the Program v3 particle effect`,
    detail: { path },
  });

const invalid = (
  path: string,
  expected: string,
  emitterId?: string,
  code: ParticleCodeSourceError['code'] = 'vfx-source-invalid',
): Result<never, ParticleCodeSourceError> =>
  err({
    code,
    expected,
    hint: `repair ${path} and recook the particle effect`,
    detail: emitterId === undefined ? { path } : { path, emitterId },
  });

const rendererInvalid = (path: string, expected: string, id: string) =>
  invalid(path, expected, id, 'vfx-source-renderer-invalid');

const eventInvalid = (
  code: 'vfx-source-channel-invalid' | 'vfx-source-event-invalid',
  path: string,
  expected: string,
  emitterId?: string,
) => invalid(path, expected, emitterId, code);

function parseParameters(
  value: unknown,
): Result<ParticleEffectSourceV3['parameters'], ParticleCodeSourceError> {
  if (value === undefined) return ok(undefined);
  if (!isRecord(value)) return fail('parameters', 'an object of name -> { type, default? }');
  const names = Object.keys(value);
  if (names.length > VFX_PARAMETER_MAX)
    return fail('parameters', `at most ${VFX_PARAMETER_MAX} parameters`);
  const types = Object.keys(WGSL_NUMERIC_LAYOUT).join(', ');
  const parsed: Record<string, ParticleEffectParameterSourceV3> = {};
  for (const name of names) {
    const path = `parameters.${name}`;
    if (!VFX_PARAMETER_NAME.test(name) || name.toLowerCase().startsWith('forgeax'))
      return fail(path, 'a WGSL identifier that does not start with forgeax');
    const entry = value[name];
    if (!isRecord(entry)) return fail(path, '{ type, default? }');
    const extra = unknownField(entry, ['type', 'default']);
    if (extra !== undefined) return fail(`${path}.${extra}`, 'type and default only');
    const type = typeof entry.type === 'string' ? normalizeParameterType(entry.type) : entry.type;
    if (typeof type !== 'string' || !Object.hasOwn(WGSL_NUMERIC_LAYOUT, type))
      return fail(`${path}.type`, `one of ${types}`);
    if (entry.default !== undefined && !vfxValueMatches(type as VfxValueType, entry.default))
      return fail(`${path}.default`, `a finite default matching ${type}`);
    parsed[name] =
      entry.default === undefined
        ? { type: type as VfxValueType }
        : { type: type as VfxValueType, default: entry.default as VfxValue };
  }
  return ok(Object.freeze(parsed));
}

/**
 * Renderer semantic vocabulary shared by source validation and compiler
 * reflection. Keeping the allowed keys here prevents a parser/compiler drift
 * where a typo is accepted by one boundary and ignored by the other.
 */
export const PARTICLE_RENDERER_SEMANTICS: Readonly<
  Record<ParticleRendererSourceV3['kind'], readonly ParticleRendererSemantic[]>
> = Object.freeze({
  billboard: Object.freeze([
    'position',
    'color',
    'size',
    'rotation',
    'age',
    'subImage',
    'sort',
    'visibility',
  ] as const),
  mesh: Object.freeze(['position', 'color', 'orientation', 'scale', 'sort', 'visibility'] as const),
  ribbon: Object.freeze(['position', 'color', 'width'] as const),
  trail: Object.freeze(['position', 'color', 'width', 'taper'] as const),
  beam: Object.freeze(['position', 'endpoint', 'color', 'width'] as const),
});

const coreAttr = (name: VfxParticleCoreAttribute): ParticleAttributeRef => ({
  source: 'core',
  name,
});

const DEFAULT_RENDERER_ATTRIBUTES: Readonly<
  Record<ParticleRendererSourceV3['kind'], ParticleRendererSemanticMap>
> = {
  billboard: {
    position: coreAttr('position'),
    color: coreAttr('color'),
    size: coreAttr('sprite_size'),
    rotation: coreAttr('sprite_rotation'),
    age: coreAttr('age'),
    visibility: coreAttr('alive'),
  },
  mesh: {
    position: coreAttr('position'),
    color: coreAttr('color'),
    orientation: coreAttr('mesh_orientation'),
    scale: coreAttr('mesh_scale'),
    visibility: coreAttr('alive'),
  },
  ribbon: { position: coreAttr('position'), color: coreAttr('color') },
  trail: { position: coreAttr('position'), color: coreAttr('color') },
  beam: {
    position: coreAttr('position'),
    endpoint: coreAttr('velocity'),
    color: coreAttr('color'),
  },
};

/** Default mapping for fields with implicit runtime behavior; overrides merge in the compiler. */
export function defaultParticleRendererAttributes(
  kind: ParticleRendererSourceV3['kind'],
): ParticleRendererSemanticMap {
  return { ...DEFAULT_RENDERER_ATTRIBUTES[kind] };
}

const COMMON_RENDERER_FIELDS = [
  'kind',
  'material',
  'enabled',
  'capacity',
  'overflow',
  'width',
  'attributes',
  'materialInputs',
] as const;

const RENDERER_ALLOWED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  billboard: [
    ...COMMON_RENDERER_FIELDS,
    'blend',
    'textureSheet',
    'pivot',
    'softParticle',
    'sorting',
    'shading',
  ],
  mesh: [
    'kind',
    'material',
    'mesh',
    'submesh',
    'sorting',
    'enabled',
    'attributes',
    'materialInputs',
    'lighting',
    'castShadows',
    'receiveShadows',
  ],
  ribbon: [...COMMON_RENDERER_FIELDS, 'stripKey', 'twist', 'facing'],
  trail: [...COMMON_RENDERER_FIELDS, 'historyLength', 'taper'],
  beam: [...COMMON_RENDERER_FIELDS, 'endpointField', 'taper'],
};

const WATER_EMISSION_FIELDS = [
  'scanCellCapacity',
  'maxParticlesPerFrame',
  'minimumWaterDepthM',
  'minimumEmissionAmount',
  'globalEmissionMultiplier',
  'maximumEmissionPerCell',
  'criteria',
  'depthRestrictionRangeM',
  'speedRestrictionRangeMPerSec',
  'particle',
] as const;

const WATER_CRITERIA_NAMES = [
  'curvature',
  'vorticity',
  'flowSpeed',
  'velocityOffsetDepthDifference',
] as const;

const WATER_PARTICLE_FIELDS = [
  'normalSpeedMPerSec',
  'randomSpeedMPerSec',
  'accelerationMPerSec2',
  'lifetimeSeconds',
  'initialSizeRangeM',
  'uniformSizeMultiplier',
  'alphaCurveSamples',
  'sizeCurveSamples',
] as const;

const EMITTER_FIELDS = [
  'id',
  'capacity',
  'backend',
  'space',
  'bounds',
  'schedule',
  'program',
  'renderers',
  'channels',
  'events',
  'waterGridEmission',
  'simulationWhenCulled',
  'forceFields',
  'pool',
] as const;

function validateAttributes(
  value: unknown,
  path: string,
): Result<ParticleRendererSemanticMap | undefined, ParticleCodeSourceError> {
  if (value === undefined) return ok(undefined);
  if (!isRecord(value)) return fail(path, 'a semantic-to-attribute object');
  for (const [semantic, reference] of Object.entries(value)) {
    if (!isRecord(reference) || (reference.source !== 'core' && reference.source !== 'custom'))
      return fail(`${path}.${semantic}`, "{ source: 'core' | 'custom', name: string }");
    if (typeof reference.name !== 'string' || !IDENTIFIER_PATTERN.test(reference.name))
      return fail(`${path}.${semantic}.name`, 'a non-empty identifier');
    if (reference.source === 'core' && !isParticleCoreAttribute(reference.name))
      return fail(`${path}.${semantic}.name`, 'a VfxParticle core attribute');
    const extra = unknownField(reference, ['source', 'name']);
    if (extra !== undefined) return fail(`${path}.${semantic}.${extra}`, 'source and name only');
  }
  return ok(value as ParticleRendererSemanticMap);
}

function validateMaterialInputs(
  value: unknown,
  path: string,
): Result<readonly string[] | undefined, ParticleCodeSourceError> {
  if (value === undefined) return ok(undefined);
  if (
    !Array.isArray(value) ||
    value.length > 4 ||
    value.some((entry) => typeof entry !== 'string' || !IDENTIFIER_PATTERN.test(entry))
  )
    return fail(path, 'at most four unique particle input names');
  if (new Set(value).size !== value.length) return fail(path, 'unique particle input names');
  return ok(Object.freeze([...value]));
}

/** Topology-independent option fields that any renderer kind may carry. */
function rendererOptionFailure(
  value: Record<string, unknown>,
  path: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (value.lighting !== undefined && value.lighting !== 'unlit' && value.lighting !== 'standard')
    return fail(`${path}.lighting`, 'unlit or standard');
  for (const field of ['castShadows', 'receiveShadows'] as const)
    if (value[field] !== undefined && typeof value[field] !== 'boolean')
      return fail(`${path}.${field}`, 'a boolean');
  for (const field of ['twist', 'taper'] as const)
    if (
      value[field] !== undefined &&
      (typeof value[field] !== 'number' || !Number.isFinite(value[field]))
    )
      return fail(`${path}.${field}`, 'a finite number');
  if (
    value.facing !== undefined &&
    value.facing !== 'camera' &&
    value.facing !== 'velocity' &&
    value.facing !== 'custom'
  )
    return fail(`${path}.facing`, 'camera, velocity, or custom');
  if (
    value.sorting !== undefined &&
    (value.kind === 'billboard' || value.kind === 'mesh') &&
    !isParticleRendererSortingV3(value.sorting)
  )
    return fail(`${path}.sorting`, 'a Program v3 sorting mode');
  return undefined;
}

/** Every mapped semantic must belong to the renderer topology's vocabulary. */
function rendererSemanticFailure(
  kind: string,
  attributes: ParticleRendererSemanticMap | undefined,
  path: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (attributes === undefined) return undefined;
  const supported = PARTICLE_RENDERER_SEMANTICS[kind as ParticleRendererSourceV3['kind']];
  for (const semantic of Object.keys(attributes))
    if (!supported?.includes(semantic as ParticleRendererSemantic))
      return fail(
        `${path}.attributes.${semantic}`,
        'a semantic supported by this renderer topology',
      );
  return undefined;
}

function meshRendererFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
  runtimeReferences: boolean,
): Result<never, ParticleCodeSourceError> | undefined {
  const playerMesh =
    isRecord(value.mesh) && value.mesh.source === 'player' && Object.keys(value.mesh).length === 1;
  if (
    (!isNonEmptyText(value.mesh) &&
      !playerMesh &&
      !(runtimeReferences && typeof value.mesh === 'number')) ||
    (value.submesh !== undefined && !isNonNegInt(value.submesh))
  )
    return rendererInvalid(
      path,
      'a mesh GUID or { source: "player" }, with a non-negative submesh',
      id,
    );
  return undefined;
}

/** Instance-buffer controls shared by billboard and strip renderers. */
function rendererBufferFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
    return rendererInvalid(`${path}.enabled`, 'a boolean enabled flag', id);
  if (value.capacity !== undefined && !isPosInt(value.capacity, 65536))
    return rendererInvalid(`${path}.capacity`, 'a positive capacity no greater than 65536', id);
  if (
    value.overflow !== undefined &&
    value.overflow !== 'drop-newest' &&
    value.overflow !== 'drop-oldest'
  )
    return rendererInvalid(`${path}.overflow`, 'drop-newest or drop-oldest', id);
  if (value.width !== undefined && (!isFiniteF32(value.width) || value.width <= 0))
    return rendererInvalid(`${path}.width`, 'a positive finite width', id);
  return undefined;
}

function textureSheetValid(sheet: Record<string, unknown>): boolean {
  return (
    unknownField(sheet, ['columns', 'rows', 'frameRate', 'frameCount']) === undefined &&
    isPosInt(sheet.columns, 64) &&
    isPosInt(sheet.rows, 64) &&
    isFiniteF32(sheet.frameRate) &&
    sheet.frameRate >= 0 &&
    (sheet.frameCount === undefined || isPosInt(sheet.frameCount, sheet.columns * sheet.rows))
  );
}

function billboardRendererFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (
    value.blend !== undefined &&
    value.blend !== 'additive' &&
    value.blend !== 'alpha' &&
    value.blend !== 'opaque-cutout'
  )
    return rendererInvalid(`${path}.blend`, 'additive, alpha, or opaque-cutout', id);
  if (
    value.pivot !== undefined &&
    (!isFiniteVec(value.pivot, 2) || value.pivot.some((v) => v < -1 || v > 1))
  )
    return rendererInvalid(`${path}.pivot`, 'two finite values in the -1..1 range', id);
  if (value.textureSheet !== undefined) {
    if (!isRecord(value.textureSheet))
      return rendererInvalid(`${path}.textureSheet`, 'a texture sheet object', id);
    if (!textureSheetValid(value.textureSheet))
      return rendererInvalid(`${path}.textureSheet`, 'a bounded texture sheet declaration', id);
  }
  if (value.softParticle !== undefined) {
    if (!isRecord(value.softParticle))
      return rendererInvalid(`${path}.softParticle`, 'a soft-particle object', id);
    if (
      unknownField(value.softParticle, ['fadeDistance']) !== undefined ||
      !isFiniteF32(value.softParticle.fadeDistance) ||
      value.softParticle.fadeDistance <= 0
    )
      return rendererInvalid(`${path}.softParticle`, 'a positive scene-depth fade distance', id);
  }
  return undefined;
}

/** Ribbon, trail and beam topologies each require their strip declaration. */
function stripRendererFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (value.kind === 'ribbon') {
    if (value.stripKey !== 'alive-index' || !isPosInt(value.capacity))
      return rendererInvalid(path, "stripKey 'alive-index' and positive capacity", id);
    return undefined;
  }
  if (value.kind === 'trail') {
    if (!isPosInt(value.historyLength, 256) || !isPosInt(value.capacity))
      return rendererInvalid(path, 'a bounded trail historyLength and positive capacity', id);
    return undefined;
  }
  if (value.kind === 'beam') {
    if (value.endpointField !== 'velocity' || !isPosInt(value.capacity))
      return rendererInvalid(path, "endpointField 'velocity' and positive capacity", id);
    return undefined;
  }
  return rendererInvalid(path, 'billboard, mesh, ribbon, trail, or beam', id);
}

/** Topology-specific declaration of a renderer whose common fields already validated. */
function rendererTopologyFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
  runtimeReferences: boolean,
): Result<never, ParticleCodeSourceError> | undefined {
  if (value.kind === 'mesh') return meshRendererFailure(value, path, id, runtimeReferences);
  return (
    rendererBufferFailure(value, path, id) ??
    (value.kind === 'billboard'
      ? billboardRendererFailure(value, path, id)
      : stripRendererFailure(value, path, id))
  );
}

function rendererShadingAndTopologyFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
  runtimeReferences: boolean,
): Result<never, ParticleCodeSourceError> | undefined {
  if (
    value.shading !== undefined &&
    (!isRecord(value.shading) || value.shading.kind !== 'translucent-water-sphere')
  )
    return fail(`${path}.shading`, "{ kind: 'translucent-water-sphere' }");
  if (
    (!isNonEmptyText(value.material) &&
      !(runtimeReferences && typeof value.material === 'number')) ||
    !isNonEmptyText(value.kind)
  )
    return rendererInvalid(path, 'a supported renderer object', id);
  return rendererTopologyFailure(value, path, id, runtimeReferences);
}

function validateRenderer(
  value: unknown,
  emitterIndex: number,
  index: number,
  id: string,
  runtimeReferences = false,
): Result<ParticleRendererSourceV3, ParticleCodeSourceError> {
  const path = `emitters[${emitterIndex}].renderers[${index}]`;
  if (
    !isRecord(value) ||
    typeof value.kind !== 'string' ||
    (typeof value.material !== 'string' &&
      !(runtimeReferences && typeof value.material === 'number'))
  )
    return fail(path, 'a Program v3 renderer object');
  const unknown = unknownField(value, RENDERER_ALLOWED_FIELDS[value.kind] ?? ['kind']);
  if (unknown !== undefined)
    return fail(`${path}.${unknown}`, 'a supported Program v3 renderer field');
  const option = rendererOptionFailure(value, path);
  if (option !== undefined) return option;
  const attrs = validateAttributes(value.attributes, `${path}.attributes`);
  if (!attrs.ok) return attrs;
  const semantic = rendererSemanticFailure(value.kind, attrs.value, path);
  if (semantic !== undefined) return semantic;
  const inputs = validateMaterialInputs(value.materialInputs, `${path}.materialInputs`);
  if (!inputs.ok) return inputs;
  const failure = rendererShadingAndTopologyFailure(value, path, id, runtimeReferences);
  if (failure !== undefined) return failure;
  return ok({
    ...(value as unknown as ParticleRendererSourceV3),
    ...(attrs.value === undefined ? {} : { attributes: attrs.value }),
    ...(inputs.value === undefined ? {} : { materialInputs: inputs.value }),
  });
}

function emitterBoundsFailure(
  bounds: unknown,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (!isRecord(bounds)) return invalid(`${path}.bounds`, 'fixed aabb or sphere bounds', id);
  const allowed =
    bounds.kind === 'aabb'
      ? ['kind', 'min', 'max']
      : bounds.kind === 'sphere'
        ? ['kind', 'center', 'radius']
        : ['kind'];
  const extra = unknownField(bounds, allowed);
  if (extra !== undefined)
    return invalid(`${path}.bounds.${extra}`, 'a supported bounds field', id);
  const boundsOk =
    (bounds.kind === 'aabb' && isFiniteVec(bounds.min, 3) && isFiniteVec(bounds.max, 3)) ||
    (bounds.kind === 'sphere' &&
      isFiniteVec(bounds.center, 3) &&
      isFiniteF32(bounds.radius) &&
      bounds.radius > 0);
  return boundsOk ? undefined : invalid(`${path}.bounds`, 'valid fixed aabb or sphere bounds', id);
}

function scheduleBurstsFailure(
  bursts: unknown,
  loopDuration: unknown,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (bursts === undefined) return undefined;
  if (
    !Array.isArray(bursts) ||
    bursts.some(
      (burst) =>
        !isRecord(burst) || !isFiniteF32(burst.time) || burst.time < 0 || !isPosInt(burst.count),
    )
  )
    return invalid(`${path}.schedule.bursts`, 'non-negative timed positive bursts', id);
  for (const [burstIndex, burst] of bursts.entries()) {
    if (!isRecord(burst)) continue;
    const extra = unknownField(burst, ['time', 'count', 'spreadSeconds']);
    if (extra !== undefined)
      return invalid(
        `${path}.schedule.bursts[${burstIndex}].${extra}`,
        'a supported burst field',
        id,
      );
    if (
      burst.spreadSeconds !== undefined &&
      (!isFiniteF32(burst.spreadSeconds) ||
        burst.spreadSeconds < 0 ||
        (isFiniteF32(loopDuration) && burst.spreadSeconds > loopDuration))
    )
      return invalid(
        `${path}.schedule.bursts[${burstIndex}].spreadSeconds`,
        'non-negative finite seconds, no longer than an authored loop',
        id,
      );
  }
  return undefined;
}

function emitterScheduleFailure(
  schedule: unknown,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (!isRecord(schedule) || !isFiniteF32(schedule.rate) || schedule.rate < 0)
    return invalid(`${path}.schedule`, 'a non-negative spawn schedule', id);
  const extra = unknownField(schedule, [
    'rate',
    'bursts',
    'loopDuration',
    'warmupSeconds',
    'randomness',
  ]);
  if (extra !== undefined)
    return invalid(`${path}.schedule.${extra}`, 'a supported schedule field', id);
  const burstsFailure = scheduleBurstsFailure(schedule.bursts, schedule.loopDuration, path, id);
  if (burstsFailure !== undefined) return burstsFailure;
  if (
    schedule.loopDuration !== undefined &&
    (!isFiniteF32(schedule.loopDuration) || schedule.loopDuration <= 0)
  )
    return invalid(`${path}.schedule.loopDuration`, 'a positive finite duration', id);
  if (
    schedule.warmupSeconds !== undefined &&
    (!isFiniteF32(schedule.warmupSeconds) ||
      schedule.warmupSeconds < 0 ||
      schedule.warmupSeconds > 10)
  )
    return invalid(`${path}.schedule.warmupSeconds`, 'finite seconds in [0,10]', id);
  if (
    schedule.randomness !== undefined &&
    (!isFiniteF32(schedule.randomness) || schedule.randomness < 0 || schedule.randomness > 1)
  )
    return invalid(
      `${path}.schedule.randomness`,
      'a finite scheduling jitter fraction in [0,1]',
      id,
    );
  return undefined;
}

function waterEmissionCriteriaFailure(
  criteria: Record<string, unknown>,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  const extra = unknownField(criteria, WATER_CRITERIA_NAMES);
  if (extra !== undefined)
    return invalid(`${path}.waterGridEmission.criteria.${extra}`, 'a supported criterion', id);
  for (const name of WATER_CRITERIA_NAMES) {
    const criterion = criteria[name];
    if (
      !isRecord(criterion) ||
      unknownField(criterion, ['range', 'multiplier']) !== undefined ||
      !isOrderedNonNegPair(criterion.range) ||
      !isFiniteF32(criterion.multiplier) ||
      criterion.multiplier < 0
    )
      return invalid(
        `${path}.waterGridEmission.criteria.${name}`,
        'a finite non-negative [minimum, maximum] range and multiplier',
        id,
      );
  }
  return undefined;
}

function waterEmissionParticleFailure(
  particle: Record<string, unknown>,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  const nonNegCurve = (value: unknown, size: number) =>
    isFiniteVec(value, size) && value.every((sample) => sample >= 0);
  if (
    unknownField(particle, WATER_PARTICLE_FIELDS) !== undefined ||
    !isFiniteF32(particle.normalSpeedMPerSec) ||
    particle.normalSpeedMPerSec < 0 ||
    !isFiniteF32(particle.randomSpeedMPerSec) ||
    particle.randomSpeedMPerSec < 0 ||
    !isFiniteVec(particle.accelerationMPerSec2, 3) ||
    !isFiniteF32(particle.lifetimeSeconds) ||
    particle.lifetimeSeconds <= 0 ||
    !isOrderedNonNegPair(particle.initialSizeRangeM) ||
    !isFiniteF32(particle.uniformSizeMultiplier) ||
    particle.uniformSizeMultiplier < 0 ||
    !nonNegCurve(particle.alphaCurveSamples, 108) ||
    !nonNegCurve(particle.sizeCurveSamples, 98)
  )
    return invalid(
      `${path}.waterGridEmission.particle`,
      'finite particle motion, a positive lifetime, ordered size range, and exact 108/98-sample LUTs',
      id,
    );
  return undefined;
}

function waterEmissionAmountsValid(e: Record<string, unknown>, capacity: number): boolean {
  return (
    isPosInt(e.scanCellCapacity, 1_048_576) &&
    typeof e.maxParticlesPerFrame === 'number' &&
    Number.isSafeInteger(e.maxParticlesPerFrame) &&
    e.maxParticlesPerFrame >= 0 &&
    e.maxParticlesPerFrame <= capacity &&
    isFiniteF32(e.minimumWaterDepthM) &&
    e.minimumWaterDepthM >= 0 &&
    isFiniteF32(e.minimumEmissionAmount) &&
    e.minimumEmissionAmount >= 0 &&
    e.minimumEmissionAmount <= 1 &&
    isFiniteF32(e.globalEmissionMultiplier) &&
    e.globalEmissionMultiplier >= 0 &&
    isFiniteF32(e.maximumEmissionPerCell) &&
    e.maximumEmissionPerCell > 0 &&
    e.maximumEmissionPerCell <= 16
  );
}

function waterGridEmissionFailure(
  emission: unknown,
  path: string,
  id: string,
  capacity: number,
): Result<never, ParticleCodeSourceError> | undefined {
  if (emission === undefined) return undefined;
  if (!isRecord(emission))
    return invalid(`${path}.waterGridEmission`, 'a bounded Water grid-emission contract', id);
  const extra = unknownField(emission, WATER_EMISSION_FIELDS);
  if (extra !== undefined)
    return invalid(`${path}.waterGridEmission.${extra}`, 'a supported Water emission field', id);
  if (
    !waterEmissionAmountsValid(emission, capacity) ||
    !isOrderedNonNegPair(emission.depthRestrictionRangeM) ||
    !isOrderedNonNegPair(emission.speedRestrictionRangeMPerSec) ||
    !isRecord(emission.criteria) ||
    !isRecord(emission.particle)
  )
    return invalid(`${path}.waterGridEmission`, 'finite bounded Water emission settings', id);
  return (
    waterEmissionCriteriaFailure(emission.criteria, path, id) ??
    waterEmissionParticleFailure(emission.particle, path, id)
  );
}

/** The explicit GPU backend policy and WGSL program identity. */
function emitterExecutionFailure(
  value: Record<string, unknown>,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (!isRecord(value.backend) || value.backend.required !== 'gpu')
    return invalid(`${path}.backend`, "the explicit policy { required: 'gpu' }", id);
  const backendExtra = unknownField(value.backend, ['required']);
  if (backendExtra !== undefined)
    return invalid(`${path}.backend.${backendExtra}`, 'the required GPU policy', id);
  if (value.space !== 'local' && value.space !== 'world')
    return invalid(`${path}.space`, 'local or world', id);
  const sub =
    emitterBoundsFailure(value.bounds, path, id) ??
    emitterScheduleFailure(value.schedule, path, id);
  if (sub !== undefined) return sub;
  if (!isRecord(value.program) || !isNonEmptyText(value.program.module))
    return invalid(`${path}.program.module`, 'a WGSL module identity', id);
  const programExtra = unknownField(value.program, ['module']);
  if (programExtra !== undefined)
    return invalid(`${path}.program.${programExtra}`, 'a supported program field', id);
  return undefined;
}

function parseEmitterRenderers(
  value: unknown,
  index: number,
  path: string,
  id: string,
  runtimeReferences: boolean,
): Result<ParticleRendererSourceV3[], ParticleCodeSourceError> {
  if (!Array.isArray(value))
    return invalid(
      `${path}.renderers`,
      'an explicit renderer array (empty for simulation only)',
      id,
    );
  const renderers: ParticleRendererSourceV3[] = [];
  for (const [rendererIndex, renderer] of value.entries()) {
    const parsed = validateRenderer(renderer, index, rendererIndex, id, runtimeReferences);
    if (!parsed.ok) return parsed;
    renderers.push(parsed.value);
  }
  return ok(renderers);
}

function emitterChannelsFailure(
  channels: unknown,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (channels === undefined) return undefined;
  const code = 'vfx-source-channel-invalid' as const;
  if (!Array.isArray(channels) || channels.length === 0)
    return eventInvalid(code, `${path}.channels`, 'a non-empty bounded channel list', id);
  const channelIds = new Set<string>();
  for (const [index, channel] of channels.entries()) {
    const channelPath = `${path}.channels[${index}]`;
    if (!isRecord(channel)) return eventInvalid(code, channelPath, 'a channel object', id);
    const extra = unknownField(channel, ['id', 'payload', 'capacity', 'overflow']);
    if (extra !== undefined)
      return eventInvalid(code, `${channelPath}.${extra}`, 'a supported channel field', id);
    if (!isNonEmptyText(channel.id) || channelIds.has(channel.id))
      return eventInvalid(code, `${channelPath}.id`, 'a unique non-empty channel id', id);
    if (
      !isPosInt(channel.capacity, 65536) ||
      (channel.payload !== undefined && channel.payload !== 'impact') ||
      (channel.overflow !== 'drop-newest' && channel.overflow !== 'drop-oldest')
    )
      return eventInvalid(
        code,
        channelPath,
        'an impact channel with capacity 1..65536 and explicit overflow policy',
        id,
      );
    channelIds.add(channel.id);
  }
  return undefined;
}

function emitterEventsFailure(
  events: unknown,
  path: string,
  id: string,
): Result<never, ParticleCodeSourceError> | undefined {
  if (events === undefined) return undefined;
  const code = 'vfx-source-event-invalid' as const;
  if (!Array.isArray(events)) return eventInvalid(code, `${path}.events`, 'an event list', id);
  const eventIds = new Set<string>();
  for (const [index, event] of events.entries()) {
    const eventPath = `${path}.events[${index}]`;
    if (!isRecord(event)) return eventInvalid(code, eventPath, 'an event object', id);
    const extra = unknownField(event, ['id', 'channel', 'subEmitter', 'fanOut', 'recursionDepth']);
    if (extra !== undefined)
      return eventInvalid(code, `${eventPath}.${extra}`, 'a supported event field', id);
    if (!isNonEmptyText(event.id) || eventIds.has(event.id))
      return eventInvalid(code, `${eventPath}.id`, 'a unique event id', id);
    if (
      !isNonEmptyText(event.channel) ||
      !isNonEmptyText(event.subEmitter) ||
      !isPosInt(event.fanOut, 16) ||
      !isPosInt(event.recursionDepth, 8)
    )
      return eventInvalid(
        code,
        eventPath,
        'an event with bounded fanOut 1..16 and recursionDepth 1..8',
        id,
      );
    eventIds.add(event.id);
  }
  return undefined;
}

function parseEmitter(
  value: unknown,
  index: number,
  ids: Set<string>,
  runtimeReferences = false,
): Result<ParticleEmitterSourceV3, ParticleCodeSourceError> {
  const path = `emitters[${index}]`;
  if (!isRecord(value)) return invalid(path, 'a Program v3 emitter object');
  const extra = unknownField(value, EMITTER_FIELDS);
  if (extra !== undefined) return invalid(`${path}.${extra}`, 'a Program v3 emitter field');
  if (!isNonEmptyText(value.id) || ids.has(value.id))
    return invalid(`${path}.id`, 'a unique non-empty id');
  const id = value.id;
  ids.add(id);
  if (value.forceFields !== undefined) {
    const fields = validateVfxForceFields(
      value.forceFields,
      `${path}.forceFields`,
      runtimeReferences,
    );
    if (!fields.ok) return invalid(fields.error.detail.path, fields.error.expected, id);
  }
  if (value.pool !== undefined) {
    const pool = parseGpuSlotAllocatorSource(value.pool);
    if (!pool.ok) return invalid(`${path}.${pool.error.path}`, pool.error.expected, id);
  }
  if (!isPosInt(value.capacity)) return invalid(`${path}.capacity`, 'a positive integer', id);
  const failure =
    emitterExecutionFailure(value, path, id) ??
    waterGridEmissionFailure(value.waterGridEmission, path, id, value.capacity);
  if (failure !== undefined) return failure;
  const renderers = parseEmitterRenderers(value.renderers, index, path, id, runtimeReferences);
  if (!renderers.ok) return renderers;
  const eventFailure =
    emitterChannelsFailure(value.channels, path, id) ??
    emitterEventsFailure(value.events, path, id);
  if (eventFailure !== undefined) return eventFailure;
  if (
    value.simulationWhenCulled !== undefined &&
    value.simulationWhenCulled !== 'continue' &&
    value.simulationWhenCulled !== 'pause' &&
    value.simulationWhenCulled !== 'restart-on-visible'
  )
    return invalid(`${path}.simulationWhenCulled`, 'continue, pause, or restart-on-visible', id);
  return ok({ ...(value as unknown as ParticleEmitterSourceV3), renderers: renderers.value });
}

/** Parse the single Program v3 source shape. Older source versions are rejected. */
export function parseParticleEffectSourceV3(
  value: unknown,
  runtimeReferences = false,
): Result<ParticleEffectSourceV3, ParticleCodeSourceError> {
  if (!isRecord(value)) return fail('$', 'a Program v3 particle effect source object');
  if (value.schemaVersion !== 3)
    return err({
      code: 'vfx-source-version-unsupported',
      expected: 'ParticleEffectSource schemaVersion 3',
      hint: 'cold-cook the source with the Program v3 compiler; older versions are not executable',
      detail: { path: 'schemaVersion' },
    });
  const rootExtra = unknownField(value, ['schemaVersion', 'parameters', 'emitters']);
  if (rootExtra !== undefined)
    return fail(rootExtra, 'schemaVersion, parameters and emitters only');
  const parameters = parseParameters(value.parameters);
  if (!parameters.ok) return parameters;
  if (!Array.isArray(value.emitters) || value.emitters.length === 0)
    return fail('emitters', 'at least one Program v3 emitter');
  const ids = new Set<string>();
  const emitters: ParticleEmitterSourceV3[] = [];
  for (const [index, emitter] of value.emitters.entries()) {
    const parsed = parseEmitter(emitter, index, ids, runtimeReferences);
    if (!parsed.ok) return parsed;
    emitters.push(parsed.value);
  }
  for (const [index, emitter] of emitters.entries()) {
    const channels = new Set((emitter.channels ?? []).map((channel) => channel.id));
    for (const event of emitter.events ?? []) {
      if (!channels.has(event.channel))
        return eventInvalid(
          'vfx-source-event-invalid',
          `emitters[${index}].events.${event.id}.channel`,
          'the id of a channel declared on the same emitter',
          emitter.id,
        );
      if (!ids.has(event.subEmitter))
        return eventInvalid(
          'vfx-source-event-invalid',
          `emitters[${index}].events.${event.id}.subEmitter`,
          'the id of an emitter in the same cooked effect',
          emitter.id,
        );
    }
  }
  return ok(
    Object.freeze({
      schemaVersion: 3,
      ...(parameters.value === undefined ? {} : { parameters: parameters.value }),
      emitters: Object.freeze(emitters),
    }),
  );
}

export function defineParticleEffectSourceV3<T extends ParticleEffectSourceV3>(source: T): T {
  const parsed = parseParticleEffectSourceV3(source);
  if (!parsed.ok) throw new TypeError(`${parsed.error.code}: ${parsed.error.expected}`);
  return source;
}
