import { alignUp } from './_guards.js';
import type {
  BindGroupLayoutEntry,
  MaterialParamType,
  NumericParamType,
  ParamSchemaEntry,
  TextureBindingParamType,
} from './index.js';
import { sha256 } from './sha256.js';
import { stripWgslComments } from './wgsl-comments.js';
import { WGSL_NUMERIC_LAYOUT } from './wgsl-numeric-layout.js';

const FRAGMENT = 0x2 as GPUShaderStageFlags;

/** Numeric material ABI shared by layout derivation, WGSL emission and reflection. */
export const MATERIAL_NUMERIC_LAYOUT = /* @__PURE__ */ (() =>
  Object.freeze({
    f32: Object.freeze({ ...WGSL_NUMERIC_LAYOUT.f32, wgslType: 'f32' as const }),
    i32: Object.freeze({ ...WGSL_NUMERIC_LAYOUT.i32, wgslType: 'i32' as const }),
    u32: Object.freeze({ ...WGSL_NUMERIC_LAYOUT.u32, wgslType: 'u32' as const }),
    vec2: Object.freeze({ ...WGSL_NUMERIC_LAYOUT['vec2<f32>'], wgslType: 'vec2<f32>' as const }),
    vec3: Object.freeze({ ...WGSL_NUMERIC_LAYOUT['vec3<f32>'], wgslType: 'vec3<f32>' as const }),
    vec4: Object.freeze({ ...WGSL_NUMERIC_LAYOUT['vec4<f32>'], wgslType: 'vec4<f32>' as const }),
    color: Object.freeze({ ...WGSL_NUMERIC_LAYOUT['vec4<f32>'], wgslType: 'vec4<f32>' as const }),
  } as const satisfies Record<
    NumericParamType,
    { size: number; alignment: number; wgslType: string }
  >))();

const NUMERIC_TYPES = /* @__PURE__ */ (() =>
  new Set<string>(Object.keys(MATERIAL_NUMERIC_LAYOUT)))();

type TextureViewParamType = Exclude<TextureBindingParamType, 'sampler' | 'sampler_comparison'>;

const texLayout = <
  S extends GPUTextureSampleType,
  D extends GPUTextureViewDimension,
  E extends boolean,
  W extends string,
>(
  viewDimension: D,
  wgslType: W,
  sampleType: S,
  external: E,
) => Object.freeze({ sampleType, viewDimension, external, wgslType } as const);

/** Sampled texture ABI; sampler declarations are a separate parameter family. */
export const MATERIAL_TEXTURE_LAYOUT = /* @__PURE__ */ Object.freeze({
  texture2d: /* @__PURE__ */ texLayout('2d', 'texture_2d<f32>', 'float', false),
  texture2d_array: /* @__PURE__ */ texLayout('2d-array', 'texture_2d_array<f32>', 'float', false),
  texture3d: /* @__PURE__ */ texLayout('3d', 'texture_3d<f32>', 'float', false),
  texture_cube: /* @__PURE__ */ texLayout('cube', 'texture_cube<f32>', 'float', false),
  texture_depth_2d: /* @__PURE__ */ texLayout('2d', 'texture_depth_2d', 'depth', false),
  texture_cube_array: /* @__PURE__ */ texLayout(
    'cube-array',
    'texture_cube_array<f32>',
    'float',
    false,
  ),
  texture_external: /* @__PURE__ */ texLayout('2d', 'texture_external', 'float', true),
} as const satisfies Record<
  TextureViewParamType,
  {
    sampleType: GPUTextureSampleType;
    viewDimension: GPUTextureViewDimension;
    external: boolean;
    wgslType: string;
  }
>);

const TEXTURE_VIEW_TYPES = /* @__PURE__ */ (() =>
  new Set<string>(Object.keys(MATERIAL_TEXTURE_LAYOUT)))();

const SAMPLER_TYPES: ReadonlySet<MaterialParamType> = /* @__PURE__ */ new Set<MaterialParamType>([
  'sampler',
  'sampler_comparison',
]);

const ALL_TYPES: ReadonlySet<string> = /* @__PURE__ */ (() =>
  new Set<string>([...NUMERIC_TYPES, ...TEXTURE_VIEW_TYPES, ...SAMPLER_TYPES, 'storage_buffer']))();

function samplerBindingType(t: 'sampler' | 'sampler_comparison'): GPUSamplerBindingType {
  return t === 'sampler' ? 'filtering' : 'comparison';
}

/** Single UBO sub-entry — one merged std140 slot. */
export interface UboFieldLayout {
  readonly name: string;
  readonly offset: number;
  readonly size: number;
  readonly type: NumericParamType;
}

export interface DerivedNumericMember extends UboFieldLayout {
  readonly alignment: number;
}

export interface MaterialCoordinateRecordLayout {
  readonly parameter: string;
  readonly offset: number;
  readonly size: 48;
  readonly alignment: 16;
  readonly transformMember: string;
  readonly metadataMember: string;
  readonly rotationMember: string;
}

export const MATERIAL_RESOURCE_KINDS = ['sampler', 'texture', 'storage-buffer'] as const;
export type MaterialResourceKind = (typeof MATERIAL_RESOURCE_KINDS)[number];

export interface MaterialResourceBindingLayout {
  readonly name: string;
  readonly parameter?: string;
  readonly kind: MaterialResourceKind;
  readonly binding: number;
}

export interface MaterialBindingSpan {
  readonly group: number;
  readonly binding: number;
  readonly start: number;
  readonly end: number;
}

export interface MaterialUserRegion {
  readonly group: number;
  readonly bindingStart: number;
  readonly bindingEnd: number;
}

export interface MaterialParameterResourceProjection {
  readonly kind: 'sampler' | 'storage-buffer';
  readonly name: string;
  readonly type: 'sampler' | 'sampler_comparison' | 'storage_buffer';
  readonly resource: MaterialResourceBindingLayout;
  readonly coordinates?: never;
}

export interface MaterialParameterTextureProjection {
  readonly kind: 'texture';
  readonly name: string;
  readonly type: TextureViewParamType;
  readonly coordinates: MaterialCoordinateRecordLayout;
  readonly resource: {
    readonly parameter: string;
    readonly texture: MaterialResourceBindingLayout;
    readonly sampler: MaterialResourceBindingLayout;
  };
}

export interface MaterialParameterNumericProjection {
  readonly kind: 'numeric';
  readonly name: string;
  readonly type: NumericParamType;
  readonly member: DerivedNumericMember;
  readonly coordinates?: never;
  readonly resource?: never;
}

export type MaterialParameterProjection =
  | MaterialParameterNumericProjection
  | MaterialParameterTextureProjection
  | MaterialParameterResourceProjection;

export interface DerivedMaterialInterface {
  readonly schemaVersion: 'material-abi/1';
  readonly group: number;
  readonly visibility: GPUShaderStageFlags;
  readonly bglEntries: readonly BindGroupLayoutEntry[];
  readonly uboLayout: UboLayout;
  readonly numericMembers: readonly DerivedNumericMember[];
  readonly coordinateRecords: readonly MaterialCoordinateRecordLayout[];
  readonly resourceBindings: readonly MaterialResourceBindingLayout[];
  readonly totalBytes: number;
  readonly layoutIdentity: string;
  /** Validated parameter types, indexed once during interface derivation. */
  readonly parameterTypes: ReadonlyMap<string, MaterialParamType>;
  readonly textureFieldNames: ReadonlySet<string>;
  readonly samplerForTexture: ReadonlyMap<string, string>;
  readonly userRegionBindingEnd: number;
  readonly bindingSpans: readonly MaterialBindingSpan[];
  readonly userRegion: MaterialUserRegion;
}

export interface UboLayout {
  readonly entries: readonly UboFieldLayout[];
  readonly totalBytes: number;
}

export type DeriveOutput = DerivedMaterialInterface;

export interface ImmutableParamSchemaProjection {
  readonly ownerId: string;
  readonly revision: number;
  readonly schema: readonly ParamSchemaEntry[];
  readonly derivedInterface: DerivedMaterialInterface;
}

export interface ParamSchemaProjectionOwnerStats {
  readonly admissions: number;
  readonly derivations: number;
  readonly projections: number;
}

export type ParamSchemaDeriveObservationKind =
  | 'admitted-identity-hit'
  | 'fallback-cache-hit'
  | 'unregistered-fallback-derive'
  | 'fallback-layout-sha';

export interface ParamSchemaDeriveObserver {
  readonly enabled: boolean;
  readonly observe: (event: {
    readonly kind: ParamSchemaDeriveObservationKind;
    readonly site: string;
  }) => void;
}

interface OwnedParamSchemaProjection extends ImmutableParamSchemaProjection {
  readonly canonicalSchema: string;
}

const ADMITTED_PARAM_SCHEMA_PROJECTIONS = new WeakMap<
  readonly ParamSchemaEntry[],
  ParamSchemaDerivation
>();

interface ParamSchemaShape {
  readonly names: readonly string[];
  readonly types: readonly MaterialParamType[];
  readonly sampleTypes: readonly (string | undefined)[];
}

interface ParamSchemaDerivation {
  readonly shape: ParamSchemaShape;
  readonly derivedInterface: DerivedMaterialInterface;
  /** Exact JSON spelling of an owner-frozen schema, when it is lossless. */
  readonly canonicalSchema?: string;
}

const ADMITTED_PARAM_SCHEMAS_BY_CONTENT = /* @__PURE__ */ new Map<
  string,
  WeakRef<readonly ParamSchemaEntry[]>
>();
let collectedParamSchemas: FinalizationRegistry<string> | null | undefined;
function getCollectedParamSchemas(): FinalizationRegistry<string> | undefined {
  if (collectedParamSchemas === undefined) {
    collectedParamSchemas =
      typeof FinalizationRegistry === 'function'
        ? new FinalizationRegistry<string>((key) => {
            if (ADMITTED_PARAM_SCHEMAS_BY_CONTENT.get(key)?.deref() === undefined)
              ADMITTED_PARAM_SCHEMAS_BY_CONTENT.delete(key);
          })
        : null;
  }
  return collectedParamSchemas ?? undefined;
}

/** JSON spelling plus whether it identifies the value exactly. */
function exactSchemaJson(schema: readonly ParamSchemaEntry[]): {
  readonly text: string;
  readonly exact: boolean;
} {
  let exact = true;
  const text = JSON.stringify(schema, (_key, value: unknown) => {
    if (
      value === undefined ||
      (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
    )
      exact = false;
    else if (value !== null && typeof value === 'object') {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype)
        exact = false;
    }
    return value;
  });
  return { text, exact };
}

const UNADMITTED_PARAM_SCHEMA_PROJECTIONS = new WeakMap<
  readonly ParamSchemaEntry[],
  ParamSchemaDerivation
>();

/** Immutable/revision owner for runtime ParamSchema projections. */
export class ParamSchemaProjectionOwner {
  readonly #projections = new Map<string, OwnedParamSchemaProjection>();
  #admissions = 0;
  #derivations = 0;

  admit(args: {
    readonly ownerId: string;
    readonly revision: number;
    readonly schema: readonly ParamSchemaEntry[];
  }): ImmutableParamSchemaProjection {
    if (args.ownerId.length === 0) {
      throw new Error('ParamSchemaProjectionOwner: ownerId must be non-empty');
    }
    if (!Number.isSafeInteger(args.revision) || args.revision < 1) {
      throw new Error('ParamSchemaProjectionOwner: revision must be a positive safe integer');
    }
    this.#admissions += 1;
    const key = `${args.ownerId}\u0000${args.revision}`;
    const spelled = exactSchemaJson(args.schema);
    const existing = this.#projections.get(key);
    if (existing !== undefined) {
      if (existing.canonicalSchema !== spelled.text) {
        throw new Error(
          `ParamSchemaProjectionOwner: ${args.ownerId}@${args.revision} reused with different schema content`,
        );
      }
      return existing;
    }

    let schema = args.schema;
    let admitted = ADMITTED_PARAM_SCHEMA_PROJECTIONS.get(schema);
    if (admitted === undefined && spelled.exact) {
      const shared = ADMITTED_PARAM_SCHEMAS_BY_CONTENT.get(spelled.text)?.deref();
      const sharedDerivation =
        shared === undefined ? undefined : ADMITTED_PARAM_SCHEMA_PROJECTIONS.get(shared);
      if (shared !== undefined && sharedDerivation !== undefined) {
        schema = shared;
        admitted = sharedDerivation;
      }
    }
    if (admitted === undefined) {
      schema = freezeParamSchema(schema);
      const shape = captureParamSchemaShape(schema);
      admitted = {
        shape,
        derivedInterface: freezeDerivedMaterialInterface(derivePure(schema, shape)),
        ...(spelled.exact ? { canonicalSchema: spelled.text } : {}),
      };
      this.#derivations += 1;
      ADMITTED_PARAM_SCHEMA_PROJECTIONS.set(schema, admitted);
      if (spelled.exact) {
        ADMITTED_PARAM_SCHEMAS_BY_CONTENT.set(spelled.text, new WeakRef(schema));
        getCollectedParamSchemas()?.register(schema, spelled.text);
      }
    }
    const projection = Object.freeze({
      ownerId: args.ownerId,
      revision: args.revision,
      schema,
      derivedInterface: admitted.derivedInterface,
      // Reuse the retained spelling; equal text from this call is garbage.
      canonicalSchema: admitted.canonicalSchema ?? spelled.text,
    });
    this.#projections.set(key, projection);
    return projection;
  }

  get(ownerId: string, revision: number): ImmutableParamSchemaProjection | undefined {
    return this.#projections.get(`${ownerId}\u0000${revision}`);
  }

  stats(): ParamSchemaProjectionOwnerStats {
    return Object.freeze({
      admissions: this.#admissions,
      derivations: this.#derivations,
      projections: this.#projections.size,
    });
  }
}

/** Deterministic derivation: paramSchema -> BGL entries + UBO byte layout + field maps. */
export function derive(
  schema: readonly ParamSchemaEntry[],
  admittedReference?: readonly ParamSchemaEntry[],
): DeriveOutput {
  const admitted = ADMITTED_PARAM_SCHEMA_PROJECTIONS.get(schema);
  if (admitted !== undefined) return admitted.derivedInterface;
  return deriveUnadmitted(schema, admittedReference).derivedInterface;
}

/** Read only an existing immutable admission; compatibility inputs remain unadmitted. */
export function getAdmittedParamSchemaInterface(
  schema: readonly ParamSchemaEntry[],
): DerivedMaterialInterface | undefined {
  return ADMITTED_PARAM_SCHEMA_PROJECTIONS.get(schema)?.derivedInterface;
}

/** Debug-only observation seam for runtime compatibility consumers. */
export function deriveObserved(
  schema: readonly ParamSchemaEntry[],
  observer: ParamSchemaDeriveObserver,
  site: string,
): DeriveOutput {
  const admitted = ADMITTED_PARAM_SCHEMA_PROJECTIONS.get(schema);
  if (admitted !== undefined) {
    if (observer.enabled) observer.observe({ kind: 'admitted-identity-hit', site });
    return admitted.derivedInterface;
  }
  const result = deriveUnadmitted(schema);
  if (observer.enabled) {
    observer.observe({
      kind: result.cacheHit ? 'fallback-cache-hit' : 'unregistered-fallback-derive',
      site,
    });
    if (!result.cacheHit) observer.observe({ kind: 'fallback-layout-sha', site });
  }
  return result.derivedInterface;
}

function deriveUnadmitted(
  schema: readonly ParamSchemaEntry[],
  admittedReference?: readonly ParamSchemaEntry[],
): {
  readonly cacheHit: boolean;
  readonly derivedInterface: DerivedMaterialInterface;
} {
  const cached = UNADMITTED_PARAM_SCHEMA_PROJECTIONS.get(schema);
  const reference =
    cached === undefined && admittedReference !== undefined
      ? ADMITTED_PARAM_SCHEMA_PROJECTIONS.get(admittedReference)
      : undefined;
  const shape = captureParamSchemaShape(schema, cached?.shape ?? reference?.shape);
  if (cached !== undefined && shape === cached.shape) {
    return { cacheHit: true, derivedInterface: cached.derivedInterface };
  }

  const derivedInterface =
    reference !== undefined && shape === reference.shape
      ? reference.derivedInterface
      : freezeDerivedMaterialInterface(derivePure(schema, shape));
  UNADMITTED_PARAM_SCHEMA_PROJECTIONS.set(schema, { shape, derivedInterface });
  return { cacheHit: false, derivedInterface };
}

function copyShapePrefix(
  comparable: ParamSchemaShape,
  count: number,
  namesLength: number,
  typesLength: number,
  sampleTypesLength: number,
) {
  const names = new Array<string>(namesLength);
  const types = new Array<MaterialParamType>(typesLength);
  const sampleTypes = new Array<string | undefined>(sampleTypesLength);
  for (let prefix = 0; prefix < count; prefix++) {
    names[prefix] = comparable.names[prefix] as string;
    types[prefix] = comparable.types[prefix] as MaterialParamType;
    sampleTypes[prefix] = comparable.sampleTypes[prefix];
  }
  return { names, types, sampleTypes };
}

function captureParamSchemaShape(
  schema: readonly ParamSchemaEntry[],
  previous?: ParamSchemaShape,
): ParamSchemaShape {
  // Preserve the original three length/array-admission observations before
  // reading any entry; mutable array Proxies may change fields at these reads.
  const namesLength = schema.length;
  let names: string[] | undefined =
    previous?.names.length === namesLength ? undefined : new Array(namesLength);
  const typesLength = schema.length;
  let types: MaterialParamType[] | undefined =
    previous?.types.length === typesLength ? undefined : new Array(typesLength);
  const sampleTypesLength = schema.length;
  let sampleTypes: (string | undefined)[] | undefined =
    previous?.sampleTypes.length === sampleTypesLength ? undefined : new Array(sampleTypesLength);
  const comparable =
    names === undefined && types === undefined && sampleTypes === undefined ? previous : undefined;
  if (comparable === undefined) {
    names ??= new Array(namesLength);
    types ??= new Array(typesLength);
    sampleTypes ??= new Array(sampleTypesLength);
  }
  let visited = 0;
  for (let index = 0; index < schema.length; index++) {
    visited = index + 1;
    const entry = schema[index] as ParamSchemaEntry;
    const name = entry.name,
      type = entry.type;
    const sampleType = 'sampleType' in entry ? entry.sampleType : undefined;
    if (
      names === undefined &&
      comparable !== undefined &&
      (name !== comparable.names[index] ||
        type !== comparable.types[index] ||
        sampleType !== comparable.sampleTypes[index])
    ) {
      ({ names, types, sampleTypes } = copyShapePrefix(
        comparable,
        index,
        namesLength,
        typesLength,
        sampleTypesLength,
      ));
    }
    if (names !== undefined && types !== undefined && sampleTypes !== undefined) {
      names[index] = name;
      types[index] = type;
      sampleTypes[index] = sampleType;
    }
  }
  // Mutable author inputs still undergo every field read. Allocate detached
  // evidence only when that exact shape actually changed.
  if (names === undefined && comparable !== undefined) {
    if (visited === namesLength) return comparable;
    ({ names, types, sampleTypes } = copyShapePrefix(
      comparable,
      visited,
      namesLength,
      typesLength,
      sampleTypesLength,
    ));
  }
  const shape = Object.freeze({
    names: Object.freeze(names ?? []),
    types: Object.freeze(types ?? []),
    sampleTypes: Object.freeze(sampleTypes ?? []),
  });
  // Preserve the old comparison's names-length domain even when a Proxy
  // reports different capacities for the three evidence arrays.
  if (
    comparable === undefined &&
    previous !== undefined &&
    shape.names.length === previous.names.length
  ) {
    let equal = true;
    for (let index = 0; index < shape.names.length; index++) {
      if (
        shape.names[index] !== previous.names[index] ||
        shape.types[index] !== previous.types[index] ||
        shape.sampleTypes[index] !== previous.sampleTypes[index]
      ) {
        equal = false;
        break;
      }
    }
    if (equal) return previous;
  }
  return shape;
}

function derivePure(
  schema: readonly ParamSchemaEntry[],
  shape: ParamSchemaShape = captureParamSchemaShape(schema),
): DeriveOutput {
  const bglEntries: BindGroupLayoutEntry[] = [];
  const uboFields: UboFieldLayout[] = [];
  const numericMembers: DerivedNumericMember[] = [];
  const coordinateRecords: MaterialCoordinateRecordLayout[] = [];
  const resourceBindings: MaterialResourceBindingLayout[] = [];
  const bindingSpans: MaterialBindingSpan[] = [];
  const textureFieldNames = new Set<string>();
  const samplerForTexture = new Map<string, string>();
  const parameterTypes = new Map<string, MaterialParamType>();
  const reservedSamplerNames = new Set<string>();

  let nextBinding = 0;
  let uboCursor = 0;
  let uniformSpan: { group: 1; binding: number; start: number; end: number } | undefined;

  const ensureUboBinding = (): void => {
    if (uniformSpan !== undefined) return;
    const binding = nextBinding++;
    bglEntries.push({ binding, visibility: FRAGMENT, buffer: { type: 'uniform' } });
    uniformSpan = { group: 1, binding, start: 0, end: 0 };
    bindingSpans.push(uniformSpan);
  };
  const bindResource = (
    name: string,
    parameter: string,
    kind: MaterialResourceKind,
    entry: Omit<BindGroupLayoutEntry, 'binding' | 'visibility'>,
  ): void => {
    const binding = nextBinding++;
    bindingSpans.push({ group: 1, binding, start: 0, end: 0 });
    resourceBindings.push({ name, parameter, kind, binding });
    bglEntries.push({ binding, visibility: FRAGMENT, ...entry });
  };

  for (let index = 0; index < shape.names.length; index += 1) {
    const name = shape.names[index] as string;
    const type = shape.types[index] as MaterialParamType;
    if (name.length === 0) {
      throw new Error('derive: schema entry name must be non-empty');
    }
    if (!ALL_TYPES.has(type)) {
      throw new Error(`derive: unrecognised paramSchema type literal '${type}'`);
    }
    if (parameterTypes.has(name)) {
      throw new Error(`derive: duplicate paramSchema entry name '${name}'`);
    }
    if (reservedSamplerNames.has(name)) {
      throw new Error(`derive: paramSchema entry '${name}' collides with auto-paired sampler name`);
    }
    parameterTypes.set(name, type);

    if (NUMERIC_TYPES.has(type)) {
      const numericType = type as NumericParamType;
      const { size, alignment } = MATERIAL_NUMERIC_LAYOUT[numericType];
      ensureUboBinding();
      const offset = alignUp(uboCursor, alignment);
      uboFields.push({ name, offset, size, type: numericType });
      numericMembers.push({ name, offset, size, alignment, type: numericType });
      uboCursor = offset + size;
      continue;
    }

    if (TEXTURE_VIEW_TYPES.has(type)) {
      const texType = type as TextureViewParamType;
      ensureUboBinding();
      const coordinateOffset = alignUp(uboCursor, 16);
      const coordinates: MaterialCoordinateRecordLayout = {
        parameter: name,
        offset: coordinateOffset,
        size: 48,
        alignment: 16,
        transformMember: `${name}CoordinatesTransform`,
        metadataMember: `${name}CoordinatesMetadata`,
        rotationMember: `${name}CoordinatesRotation`,
      };
      coordinateRecords.push(coordinates);
      uboCursor = coordinateOffset + coordinates.size;
      const textureDescriptor = MATERIAL_TEXTURE_LAYOUT[texType];
      const sampleType = shape.sampleTypes[index] ?? textureDescriptor.sampleType;
      if (
        (sampleType !== textureDescriptor.sampleType &&
          !(sampleType === 'unfilterable-float' && textureDescriptor.sampleType === 'float')) ||
        (textureDescriptor.external && sampleType !== 'float')
      ) {
        throw new Error(`derive: invalid texture sample type '${sampleType}' for '${name}'`);
      }
      const viewDimension = textureDescriptor.viewDimension;
      const samplerName = `${name}_sampler`;
      if (parameterTypes.has(samplerName)) {
        throw new Error(
          `derive: auto-paired sampler name '${samplerName}' collides with existing entry`,
        );
      }
      reservedSamplerNames.add(samplerName);
      samplerForTexture.set(name, samplerName);
      bindResource(samplerName, name, 'sampler', { sampler: { type: 'filtering' } });
      bindResource(
        name,
        name,
        'texture',
        textureDescriptor.external
          ? { externalTexture: {} }
          : {
              texture: {
                sampleType: sampleType as GPUTextureSampleType,
                viewDimension,
                multisampled: false,
              },
            },
      );
      textureFieldNames.add(name);
      continue;
    }

    if (SAMPLER_TYPES.has(type)) {
      bindResource(name, name, 'sampler', {
        sampler: { type: samplerBindingType(type as 'sampler' | 'sampler_comparison') },
      });
      continue;
    }

    bindResource(name, name, 'storage-buffer', { buffer: { type: 'read-only-storage' } });
  }

  const totalBytes = uboCursor === 0 ? 0 : alignUp(uboCursor, 16);
  if (uniformSpan !== undefined) uniformSpan.end = totalBytes;
  const userRegion: MaterialUserRegion = { group: 1, bindingStart: 0, bindingEnd: nextBinding };
  const layoutIdentity = `sha256-${sha256(
    JSON.stringify({
      version: 2,
      bglEntries,
      numericMembers,
      coordinateRecords,
      resourceBindings,
      totalBytes,
      bindingSpans,
      userRegion,
    }),
  )}`;

  return {
    schemaVersion: 'material-abi/1',
    group: 1,
    visibility: FRAGMENT,
    bglEntries,
    uboLayout: { entries: uboFields, totalBytes },
    numericMembers,
    coordinateRecords,
    resourceBindings,
    totalBytes,
    layoutIdentity,
    parameterTypes,
    textureFieldNames,
    samplerForTexture,
    userRegionBindingEnd: nextBinding,
    bindingSpans,
    userRegion,
  };
}

function freezeParamSchema(schema: readonly ParamSchemaEntry[]): readonly ParamSchemaEntry[] {
  return Object.freeze(
    schema.map((entry) => {
      if ('default' in entry && !NUMERIC_TYPES.has(entry.type))
        throw new TypeError(
          `ParamSchemaProjectionOwner: ${entry.name} (${entry.type}) cannot declare a default`,
        );
      if (!('default' in entry) || entry.default === undefined) return Object.freeze({ ...entry });
      const value = entry.default;
      return Object.freeze({
        ...entry,
        default: typeof value === 'number' ? value : Object.freeze([...value]),
      });
    }),
  );
}

function freezeDerivedMaterialInterface(
  derived: DerivedMaterialInterface,
): DerivedMaterialInterface {
  deepFreeze(derived.bglEntries);
  deepFreeze(derived.uboLayout);
  deepFreeze(derived.numericMembers);
  deepFreeze(derived.coordinateRecords);
  deepFreeze(derived.resourceBindings);
  deepFreeze(derived.bindingSpans);
  deepFreeze(derived.userRegion);
  return Object.freeze({
    ...derived,
    parameterTypes: readonlyMap(derived.parameterTypes),
    textureFieldNames: readonlySet(derived.textureFieldNames),
    samplerForTexture: readonlyMap(derived.samplerForTexture),
  });
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function readonlyCollection<T extends Set<unknown> | Map<unknown, unknown>>(inner: T) {
  return {
    size: inner.size,
    has: (value: never) => inner.has(value),
    entries: () => inner.entries(),
    keys: () => inner.keys(),
    values: () => inner.values(),
    [Symbol.iterator]: () => inner[Symbol.iterator](),
  };
}

function readonlySet<T>(values: Iterable<T>): ReadonlySet<T> {
  const inner = new Set(values);
  const view: ReadonlySet<T> = Object.freeze({
    ...(readonlyCollection(inner) as Omit<ReadonlySet<T>, 'forEach'>),
    forEach(callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown) {
      for (const value of inner) callbackfn.call(thisArg, value, value, view);
    },
  });
  return view;
}

function readonlyMap<K, V>(values: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const inner = new Map(values);
  const view: ReadonlyMap<K, V> = Object.freeze({
    ...(readonlyCollection(inner) as Omit<ReadonlyMap<K, V>, 'get' | 'forEach'>),
    get: (key: K) => inner.get(key),
    forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) {
      for (const [key, value] of inner) callbackfn.call(thisArg, value, key, view);
    },
  });
  return view;
}

export function inferMaterialParameterKind(
  entry: ParamSchemaEntry,
): MaterialParameterProjection['kind'] {
  if (NUMERIC_TYPES.has(entry.type)) return 'numeric';
  if (TEXTURE_VIEW_TYPES.has(entry.type)) return 'texture';
  if (entry.type === 'storage_buffer') return 'storage-buffer';
  return 'sampler';
}

const USER_REGION_TEXTURE_FIELDS: readonly string[] = [
  'baseColorTexture',
  'metallicRoughnessTexture',
  'normalTexture',
];

export function findUndeclaredSampledTextures(
  wgslSource: string,
  schema: readonly ParamSchemaEntry[],
): readonly string[] {
  const declared = derive(schema).textureFieldNames;
  const clean = stripWgslComments(wgslSource);
  const sampleRe = /textureSample[A-Za-z]*\(\s*([A-Za-z_][A-Za-z0-9_]*)/g;
  const sampled = new Set<string>();
  for (let m = sampleRe.exec(clean); m !== null; m = sampleRe.exec(clean)) {
    const name = m[1];
    if (name !== undefined) sampled.add(name);
  }
  return USER_REGION_TEXTURE_FIELDS.filter((f) => sampled.has(f) && !declared.has(f));
}
