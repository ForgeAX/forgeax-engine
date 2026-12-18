import {
  allUndefined,
  isNonEmptyString,
  isNonNegInt as isNonNegativeLayoutInteger,
  isPosInt as isPositiveLayoutInteger,
  isRecord as isReflectionRecord,
  isUniqueValues,
  alignUp as roundUpLayout,
} from './_guards.js';
import { isDeepFrozenJson } from './frozen-json.js';

/** GPU texture format enum (e.g. 'rgba8unorm' / 'depth24plus' / ...). */
export type TextureFormat = GPUTextureFormat;

/** GPU compare function ('never' / 'less' / 'equal' / 'less-equal' / 'greater' / 'not-equal' / 'greater-equal' / 'always'). */
export type CompareFunction = GPUCompareFunction;

/** GPU filter mode ('nearest' / 'linear'). */
export type FilterMode = GPUFilterMode;

/** GPU address mode ('clamp-to-edge' / 'repeat' / 'mirror-repeat'). */
export type AddressMode = GPUAddressMode;

/** GPU primitive topology ('point-list' / 'line-list' / 'line-strip' / 'triangle-list' / 'triangle-strip'). */
export * from './primitive-topology.js';

/** Single shader manifest entry — trio + 4-field manifest SSOT. */
/** Compile-time reads from one selected shader entry and its reachable helpers. */
export interface ShaderBindingReads {
  readonly group: number;
  readonly binding: number;
  /** Struct fields; omitted means the complete bound resource. */
  readonly fields?: readonly string[];
}
/** Native validated entry effects, including reachable helper calls. */
export interface ShaderEntryPointEffects {
  readonly mayDiscard: boolean;
  readonly writesDepth: boolean;
  readonly writesSampleMask: boolean;
  /** Bound storage buffers/textures, including atomic writes; excludes private/workgroup state. */
  readonly writesStorage: boolean;
}
export interface ShaderEntryPointReads {
  readonly name: string;
  readonly stage: 'vertex' | 'fragment' | 'compute';
  readonly bindings: readonly ShaderBindingReads[];
  /** Missing legacy metadata is unknown, never proof of an effect-free entry. */
  readonly effects?: ShaderEntryPointEffects;
  /** Optional compiler capability. Absence is unknown, never an empty read set. */
  readonly valueReads?: ShaderValueMemberReads;
}

/** Typed value reads in one entry's actual helper call closure, independent of buffer origins. */
export interface ShaderValueMemberReads {
  readonly schemaVersion: 'shader-value-member-reads/1';
  readonly structs: readonly {
    readonly typeDescriptor: Extract<ShaderReflectionTypeDescriptor, { kind: 'struct' }>;
    /** Omitted means complete aggregate consumption; [] means observed with no member reads. */
    readonly fields?: readonly string[];
    /** Lexical globals read by typed-argument consumers and their helpers. Omitted is unknown. */
    readonly consumerGlobals?: readonly ShaderConsumerGlobal[];
  }[];
}

export type ShaderConsumerGlobal =
  | { readonly kind: 'bound'; readonly group: number; readonly binding: number }
  | { readonly kind: 'unbound'; readonly name: string; readonly addressSpace: string };

/** Naga-derived byte layout for one member of a bound shader resource. */
export interface ShaderReflectionMember {
  readonly name: string;
  readonly type: string;
  readonly offset: number;
  readonly size: number;
  readonly alignment: number;
  readonly typeDescriptor: ShaderReflectionTypeDescriptor;
}

export type ShaderReflectionArraySize =
  | { readonly kind: 'constant'; readonly count: number }
  | { readonly kind: 'pending'; readonly overrideId: number }
  | { readonly kind: 'dynamic' };

export type ShaderReflectionTypeDescriptor = {
  readonly byteSize: number;
  readonly alignment: number;
} & (
  | {
      readonly kind: 'scalar' | 'atomic';
      readonly scalarKind: string;
      readonly width: number;
    }
  | {
      readonly kind: 'vector';
      readonly scalarKind: string;
      readonly width: number;
      readonly components: number;
    }
  | {
      readonly kind: 'matrix';
      readonly scalarKind: string;
      readonly width: number;
      readonly columns: number;
      readonly rows: number;
      readonly columnStride: number;
    }
  | {
      readonly kind: 'array';
      readonly size: ShaderReflectionArraySize;
      readonly stride: number;
      readonly element: ShaderReflectionTypeDescriptor;
    }
  | {
      readonly kind: 'struct';
      readonly name?: string;
      readonly span: number;
      readonly members: readonly ShaderReflectionMember[];
    }
);

export type ShaderResourceAccess = 'read-only' | 'write-only' | 'read-write';
export type ShaderTextureClass = 'sampled' | 'storage' | 'external';
export type ShaderTextureSampleType = 'float' | 'unfilterable-float' | 'depth' | 'sint' | 'uint';
export type ShaderTextureViewDimension = '1d' | '2d' | '2d-array' | '3d' | 'cube' | 'cube-array';

/** Naga-derived layout facts for one bound global in a compiled shader. */
export interface ShaderReflectionBoundGlobal {
  readonly group: number;
  readonly binding: number;
  readonly addressSpace: string;
  readonly resourceKind: string;
  /** Naga-derived access declared by the WGSL resource. */
  readonly resourceAccess?: ShaderResourceAccess;
  /** Naga image class; distinguishes sampled, storage, and external textures. */
  readonly textureClass?: ShaderTextureClass;
  readonly sampleType?: ShaderTextureSampleType;
  readonly viewDimension?: ShaderTextureViewDimension;
  readonly multisampled?: boolean;
  readonly storageFormat?: string;
  readonly samplerType?: 'filtering' | 'non-filtering' | 'comparison';
  readonly visibility: number;
  readonly name?: string;
  readonly members?: readonly ShaderReflectionMember[];
  readonly span?: number;
  readonly elementStride?: number;
  /** Reflected base type for an array or direct struct buffer resource. */
  readonly elementType?: string;
  /** Fixed element count for a bound array; absent for runtime-sized arrays. */
  readonly arrayLength?: number;
  /** Naga-derived recursive WGSL layout for buffer resources. */
  readonly typeDescriptor?: ShaderReflectionTypeDescriptor;
}

/** Immutable compiler reflection published with the exact selected WGSL. */
export interface ShaderReflection {
  readonly schemaVersion: 'shader-reflection/3';
  readonly boundGlobals: readonly ShaderReflectionBoundGlobal[];
  readonly uvSetCount: number;
  readonly entryPoints?: readonly ShaderEntryPointReads[];
}

const REFLECTION_RESOURCE_ENUMS: Readonly<Record<string, readonly string[]>> = {
  resourceAccess: ['read-only', 'write-only', 'read-write'],
  textureClass: ['sampled', 'storage', 'external'],
  sampleType: ['float', 'unfilterable-float', 'depth', 'sint', 'uint'],
  viewDimension: ['1d', '2d', '2d-array', '3d', 'cube', 'cube-array'],
  samplerType: ['filtering', 'non-filtering', 'comparison'],
};
const IMAGE_FACT_KEYS = [
  'textureClass',
  'sampleType',
  'viewDimension',
  'multisampled',
  'storageFormat',
] as const;
const RESOURCE_FACT_KEYS = /* @__PURE__ */ (() =>
  ['resourceAccess', ...IMAGE_FACT_KEYS, 'samplerType'] as const)();

function isReflectionResourceMetadataValid(global: Record<string, unknown>): boolean {
  for (const [key, allowed] of Object.entries(REFLECTION_RESOURCE_ENUMS)) {
    if (global[key] !== undefined && !allowed.includes(String(global[key]))) return false;
  }
  return (
    (global.multisampled === undefined || typeof global.multisampled === 'boolean') &&
    (global.storageFormat === undefined || isNonEmptyString(global.storageFormat))
  );
}

function isReflectionTextureResource(global: Record<string, unknown>): boolean {
  if (
    global.addressSpace !== 'handle' ||
    global.resourceAccess === undefined ||
    global.samplerType !== undefined
  )
    return false;
  switch (global.textureClass) {
    case 'sampled':
      return (
        global.resourceAccess === 'read-only' &&
        global.sampleType !== undefined &&
        global.viewDimension !== undefined &&
        typeof global.multisampled === 'boolean' &&
        global.storageFormat === undefined
      );
    case 'storage':
      return (
        global.sampleType === undefined &&
        global.viewDimension !== undefined &&
        global.multisampled === undefined &&
        global.storageFormat !== undefined
      );
    case 'external':
      return (
        global.resourceAccess === 'read-only' &&
        global.viewDimension !== undefined &&
        allUndefined(global, ['sampleType', 'multisampled', 'storageFormat'])
      );
    default:
      return false;
  }
}

function isShaderReflectionResourceFacts(global: Record<string, unknown>): boolean {
  if (allUndefined(global, RESOURCE_FACT_KEYS)) return true;
  if (!isReflectionResourceMetadataValid(global)) return false;
  const imageFactsAbsent = allUndefined(global, IMAGE_FACT_KEYS);
  switch (global.resourceKind) {
    case 'buffer':
      return (
        global.addressSpace === 'uniform' &&
        global.resourceAccess === 'read-only' &&
        imageFactsAbsent &&
        global.samplerType === undefined
      );
    case 'storage-buffer':
      return (
        global.addressSpace === 'storage' &&
        global.resourceAccess !== undefined &&
        imageFactsAbsent &&
        global.samplerType === undefined
      );
    case 'texture':
      return isReflectionTextureResource(global);
    case 'sampler':
      return (
        global.addressSpace === 'handle' &&
        global.resourceAccess === 'read-only' &&
        global.samplerType !== undefined &&
        imageFactsAbsent
      );
    default:
      return false;
  }
}

const REFLECTION_SCALAR_KINDS: ReadonlySet<string> = new Set([
  'float',
  'sint',
  'uint',
  'bool',
  'abstract-int',
  'abstract-float',
]);

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(Math.log2(value));
}

function isSafeLayoutProduct(left: number, right: number): boolean {
  return Number.isSafeInteger(left * right);
}

function reflectionTypeName(descriptor: ShaderReflectionTypeDescriptor): string {
  const scalar = (kind: string, width: number) => {
    if (kind === 'bool' || kind === 'abstract-int' || kind === 'abstract-float') return kind;
    return `${kind === 'float' ? 'f' : kind === 'sint' ? 'i' : 'u'}${width * 8}`;
  };
  switch (descriptor.kind) {
    case 'scalar':
      return scalar(descriptor.scalarKind, descriptor.width);
    case 'atomic':
      return `atomic<${scalar(descriptor.scalarKind, descriptor.width)}>`;
    case 'vector':
      return `vec${descriptor.components}<${scalar(descriptor.scalarKind, descriptor.width)}>`;
    case 'matrix':
      return `mat${descriptor.columns}x${descriptor.rows}<${scalar(descriptor.scalarKind, descriptor.width)}>`;
    case 'array':
      return 'array';
    case 'struct':
      return descriptor.name ?? 'struct';
  }
}

function isReflectionMember(value: unknown, depth: number): value is ShaderReflectionMember {
  if (!isReflectionRecord(value) || depth > 64) return false;
  const descriptor = value.typeDescriptor;
  return (
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    typeof value.type === 'string' &&
    value.type.length > 0 &&
    isNonNegativeLayoutInteger(value.offset) &&
    isNonNegativeLayoutInteger(value.size) &&
    isPositiveLayoutInteger(value.alignment) &&
    value.offset % value.alignment === 0 &&
    isShaderReflectionTypeDescriptor(descriptor, depth + 1) &&
    value.type === reflectionTypeName(descriptor) &&
    value.size === descriptor.byteSize &&
    value.alignment === descriptor.alignment
  );
}

function isReflectionMembers(
  value: unknown,
  span: number,
  depth: number,
): value is readonly ShaderReflectionMember[] {
  if (!Array.isArray(value) || depth > 64) return false;
  let end = 0;
  const names = new Set<string>();
  return value.every((candidate, index) => {
    if (!isReflectionMember(candidate, depth + 1) || candidate.offset < end) return false;
    if (names.has(candidate.name)) return false;
    names.add(candidate.name);
    end = candidate.offset + candidate.size;
    if (!Number.isSafeInteger(end)) return false;
    if (end <= span) return true;
    const size =
      candidate.typeDescriptor.kind === 'array' ? candidate.typeDescriptor.size : undefined;
    return index === value.length - 1 && size?.kind === 'dynamic';
  });
}

function isReflectionScalarDescriptor(
  value: Record<string, unknown>,
  alignment: number,
  byteSize: number,
): boolean {
  const width = value.width;
  const scalarKind = value.scalarKind;
  return (
    typeof scalarKind === 'string' &&
    REFLECTION_SCALAR_KINDS.has(scalarKind) &&
    isPositiveLayoutInteger(width) &&
    [1, 2, 4, 8].includes(width) &&
    byteSize === width &&
    alignment === width
  );
}

function isReflectionVectorDescriptor(
  value: Record<string, unknown>,
  alignment: number,
  byteSize: number,
): boolean {
  const width = value.width;
  const components = value.components;
  return (
    typeof value.scalarKind === 'string' &&
    REFLECTION_SCALAR_KINDS.has(value.scalarKind) &&
    isPositiveLayoutInteger(width) &&
    [1, 2, 4, 8].includes(width) &&
    isPositiveLayoutInteger(components) &&
    [2, 3, 4].includes(components) &&
    isSafeLayoutProduct(width, components) &&
    byteSize === width * components &&
    alignment === width * (components === 2 ? 2 : 4)
  );
}

function isReflectionMatrixDescriptor(
  value: Record<string, unknown>,
  alignment: number,
  byteSize: number,
): boolean {
  const width = value.width;
  const columns = value.columns;
  const rows = value.rows;
  const columnStride = value.columnStride;
  return (
    value.scalarKind === 'float' &&
    isPositiveLayoutInteger(width) &&
    [2, 4, 8].includes(width) &&
    isPositiveLayoutInteger(columns) &&
    [2, 3, 4].includes(columns) &&
    isPositiveLayoutInteger(rows) &&
    [2, 3, 4].includes(rows) &&
    isPositiveLayoutInteger(columnStride) &&
    isSafeLayoutProduct(width, rows) &&
    isSafeLayoutProduct(columns, columnStride) &&
    alignment === width * (rows === 2 ? 2 : 4) &&
    columnStride === roundUpLayout(width * rows, alignment) &&
    byteSize === columns * columnStride
  );
}

function isReflectionArraySizeValid(
  size: Record<string, unknown>,
  stride: number,
  byteSize: number,
): boolean {
  switch (size.kind) {
    case 'constant':
      return (
        isPositiveLayoutInteger(size.count) &&
        isSafeLayoutProduct(stride, size.count) &&
        byteSize === stride * size.count
      );
    case 'pending':
      return isNonNegativeLayoutInteger(size.overrideId) && byteSize === 0;
    case 'dynamic':
      return byteSize === stride;
    default:
      return false;
  }
}

function isReflectionArrayDescriptor(
  value: Record<string, unknown>,
  alignment: number,
  byteSize: number,
  depth: number,
): boolean {
  const stride = value.stride;
  const element = value.element;
  const size = value.size;
  if (
    !isPositiveLayoutInteger(stride) ||
    !isShaderReflectionTypeDescriptor(element, depth + 1) ||
    alignment !== element.alignment ||
    stride < roundUpLayout(element.byteSize, alignment) ||
    stride % alignment !== 0 ||
    !isReflectionRecord(size)
  )
    return false;
  return isReflectionArraySizeValid(size, stride, byteSize);
}

function isReflectionStructDescriptor(
  value: Record<string, unknown>,
  alignment: number,
  byteSize: number,
  depth: number,
): boolean {
  const span = value.span;
  if (
    !isNonNegativeLayoutInteger(span) ||
    span !== byteSize ||
    (value.name !== undefined && typeof value.name !== 'string') ||
    !isReflectionMembers(value.members, span, depth + 1)
  )
    return false;
  const members = value.members as readonly ShaderReflectionMember[];
  const memberAlignment = members.reduce((max, member) => Math.max(max, member.alignment), 1);
  const memberEnd = members.reduce((max, member) => Math.max(max, member.offset + member.size), 0);
  return (
    alignment === memberAlignment &&
    byteSize >= roundUpLayout(memberEnd, alignment) &&
    (alignment === 1 || byteSize % alignment === 0)
  );
}

function isShaderReflectionTypeDescriptor(
  value: unknown,
  depth = 0,
): value is ShaderReflectionTypeDescriptor {
  if (!isReflectionRecord(value) || depth > 64) return false;
  const alignment = value.alignment;
  const byteSize = value.byteSize;
  if (
    !isPositiveLayoutInteger(alignment) ||
    !isPowerOfTwo(alignment) ||
    !isNonNegativeLayoutInteger(byteSize)
  )
    return false;
  switch (value.kind) {
    case 'scalar':
    case 'atomic':
      return isReflectionScalarDescriptor(value, alignment, byteSize);
    case 'vector':
      return isReflectionVectorDescriptor(value, alignment, byteSize);
    case 'matrix':
      return isReflectionMatrixDescriptor(value, alignment, byteSize);
    case 'array':
      return isReflectionArrayDescriptor(value, alignment, byteSize, depth);
    case 'struct':
      return isReflectionStructDescriptor(value, alignment, byteSize, depth);
    default:
      return false;
  }
}

function sameReflectionValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameReflectionValue(value, right[index]))
    );
  }
  if (!isReflectionRecord(left) || !isReflectionRecord(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) => key === rightKeys[index] && sameReflectionValue(left[key], right[key]),
    )
  );
}

function reflectedStructForBuffer(
  descriptor: ShaderReflectionTypeDescriptor,
): Extract<ShaderReflectionTypeDescriptor, { kind: 'struct' }> | undefined {
  if (descriptor.kind === 'struct') return descriptor;
  if (descriptor.kind === 'array' && descriptor.element.kind === 'struct') {
    return descriptor.element;
  }
  return undefined;
}

interface ReflectionBufferProjection {
  readonly members: readonly ShaderReflectionMember[];
  readonly span: number;
  readonly elementType: string | undefined;
  readonly elementStride: number | undefined;
  readonly arrayLength: number | undefined;
}

function reflectionBufferProjection(
  descriptor: ShaderReflectionTypeDescriptor,
  addressSpace: unknown,
): ReflectionBufferProjection {
  const struct = reflectedStructForBuffer(descriptor);
  const elementType =
    descriptor.kind === 'array'
      ? reflectionTypeName(descriptor.element)
      : descriptor.kind === 'struct'
        ? 'struct'
        : undefined;
  return {
    members: struct?.members ?? [],
    span: struct?.span ?? 0,
    elementType,
    elementStride:
      descriptor.kind === 'array'
        ? descriptor.stride
        : addressSpace === 'storage'
          ? descriptor.byteSize
          : undefined,
    arrayLength:
      descriptor.kind === 'array' && descriptor.size.kind === 'constant'
        ? descriptor.size.count
        : undefined,
  };
}

function isReflectionBufferMembersMatch(
  actual: readonly unknown[],
  expected: readonly ShaderReflectionMember[],
  span: number,
): boolean {
  return (
    isReflectionMembers(actual, span, 0) &&
    actual.length === expected.length &&
    actual.every((candidate, index) => sameReflectionValue(candidate, expected[index]))
  );
}

const BUFFER_LAYOUT_KEYS = [
  'typeDescriptor',
  'members',
  'span',
  'elementStride',
  'elementType',
  'arrayLength',
] as const;

function hasNoReflectionBufferLayout(global: Record<string, unknown>): boolean {
  return allUndefined(global, BUFFER_LAYOUT_KEYS);
}

function isShaderReflectionBufferLayout(global: Record<string, unknown>): boolean {
  const isBuffer = global.resourceKind === 'buffer' || global.resourceKind === 'storage-buffer';
  if (!isBuffer) return hasNoReflectionBufferLayout(global);
  if (
    !isShaderReflectionTypeDescriptor(global.typeDescriptor) ||
    !Array.isArray(global.members) ||
    !isNonNegativeLayoutInteger(global.span)
  )
    return false;
  const descriptor = global.typeDescriptor;
  const addressSpace = global.addressSpace;
  if (
    (global.resourceKind === 'buffer' && addressSpace !== 'uniform') ||
    (global.resourceKind === 'storage-buffer' && addressSpace !== 'storage')
  )
    return false;
  const expected = reflectionBufferProjection(descriptor, addressSpace);
  return (
    global.span === expected.span &&
    global.elementType === expected.elementType &&
    global.elementStride === expected.elementStride &&
    global.arrayLength === expected.arrayLength &&
    isReflectionBufferMembersMatch(global.members, expected.members, expected.span)
  );
}

/** Compiler identity that qualifies a published shader artifact and its reflection. */
export interface ShaderCompilerProfile {
  readonly id: string;
  readonly language: 'wgsl';
  readonly profileVersion: string;
  readonly adapterVersion: string;
  readonly compilerVersion: string;
  readonly nagaVersion: string;
}

export interface ShaderColorTargetContract {
  readonly location: number;
  readonly format: string;
  readonly numericType: 'float' | 'sint' | 'uint';
}

/** Source-published facts WGSL reflection cannot express, such as target formats and numeric budgets. */
export interface ShaderProgramContract {
  readonly schemaVersion: 'shader-program-contract/1';
  readonly gbuffer?: import('./material-program-abi.js').MaterialGBufferLayout;
  readonly compactGbuffer?: import('./material-program-abi.js').CompactGBufferLayout;
  readonly colorTargets?: readonly ShaderColorTargetContract[];
  readonly publicationFormat?: string;
  readonly numerical?: {
    readonly intermediatePrecision?: 'f16' | 'f32';
    readonly outputRange?: readonly [number, number];
    readonly reduction?: string;
    readonly mipLevelCount?: number;
    readonly quantization?: string;
  };
}

function isShaderColorTarget(value: unknown): value is ShaderColorTargetContract {
  return (
    isReflectionRecord(value) &&
    isNonNegativeLayoutInteger(value.location) &&
    isNonEmptyString(value.format) &&
    (value.numericType === 'float' || value.numericType === 'sint' || value.numericType === 'uint')
  );
}

function isShaderColorTargets(value: unknown): value is readonly ShaderColorTargetContract[] {
  return (
    Array.isArray(value) &&
    value.every(isShaderColorTarget) &&
    isUniqueValues(value.map((candidate) => candidate.location))
  );
}

function isShaderOutputRange(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    value[0] <= value[1]
  );
}

function isShaderNumericalContract(value: unknown): boolean {
  if (!isReflectionRecord(value)) return false;
  return !(
    (value.intermediatePrecision !== undefined &&
      value.intermediatePrecision !== 'f16' &&
      value.intermediatePrecision !== 'f32') ||
    (value.outputRange !== undefined && !isShaderOutputRange(value.outputRange)) ||
    (value.reduction !== undefined && !isNonEmptyString(value.reduction)) ||
    (value.mipLevelCount !== undefined && !isPositiveLayoutInteger(value.mipLevelCount)) ||
    (value.quantization !== undefined && !isNonEmptyString(value.quantization))
  );
}

export function isShaderProgramContract(value: unknown): value is ShaderProgramContract {
  return (
    isReflectionRecord(value) &&
    value.schemaVersion === 'shader-program-contract/1' &&
    (value.publicationFormat === undefined || isNonEmptyString(value.publicationFormat)) &&
    (value.gbuffer === undefined || value.gbuffer === 'standard-gbuffer/2') &&
    (value.compactGbuffer === undefined || value.compactGbuffer === 'standard-gbuffer/4') &&
    (value.colorTargets === undefined || isShaderColorTargets(value.colorTargets)) &&
    (value.numerical === undefined || isShaderNumericalContract(value.numerical))
  );
}

const COMPILER_PROFILE_STRING_KEYS = [
  'id',
  'profileVersion',
  'adapterVersion',
  'compilerVersion',
  'nagaVersion',
] as const;

export function isShaderCompilerProfile(value: unknown): value is ShaderCompilerProfile {
  return (
    isReflectionRecord(value) &&
    value.language === 'wgsl' &&
    COMPILER_PROFILE_STRING_KEYS.every((key) => isNonEmptyString(value[key]))
  );
}

function hasValidReflectionBindingCoordinates(global: Record<string, unknown>): boolean {
  return (
    isNonNegativeLayoutInteger(global.group) &&
    isNonNegativeLayoutInteger(global.binding) &&
    isNonNegativeLayoutInteger(global.visibility)
  );
}

function hasValidReflectionOptionalLayoutFields(global: Record<string, unknown>): boolean {
  return !(
    (global.name !== undefined && typeof global.name !== 'string') ||
    (global.span !== undefined && !isNonNegativeLayoutInteger(global.span)) ||
    (global.elementStride !== undefined && !isPositiveLayoutInteger(global.elementStride)) ||
    (global.elementType !== undefined && !isNonEmptyString(global.elementType)) ||
    (global.arrayLength !== undefined &&
      (!isPositiveLayoutInteger(global.arrayLength) ||
        (global.resourceKind !== 'buffer' && global.resourceKind !== 'storage-buffer') ||
        global.elementStride === undefined))
  );
}

function isShaderReflectionBoundGlobal(value: unknown): boolean {
  if (!isReflectionRecord(value)) return false;
  const global = value;
  if (
    !hasValidReflectionBindingCoordinates(global) ||
    typeof global.addressSpace !== 'string' ||
    typeof global.resourceKind !== 'string' ||
    !hasValidReflectionOptionalLayoutFields(global) ||
    !isShaderReflectionResourceFacts(global) ||
    !isShaderReflectionBufferLayout(global) ||
    (global.members !== undefined && !Array.isArray(global.members))
  )
    return false;
  return (
    global.members === undefined || isReflectionMembers(global.members, Number(global.span), 0)
  );
}

const frozenShaderReflections = new WeakSet<object>();

export function isShaderReflection(value: unknown): value is ShaderReflection {
  if (!isReflectionRecord(value)) return false;
  if (frozenShaderReflections.has(value)) return true;
  const reflection = value;
  if (
    reflection.schemaVersion !== 'shader-reflection/3' ||
    !Number.isSafeInteger(reflection.uvSetCount) ||
    Number(reflection.uvSetCount) < 0 ||
    !Array.isArray(reflection.boundGlobals)
  )
    return false;
  if (reflection.entryPoints !== undefined && !isShaderEntryPointReads(reflection.entryPoints))
    return false;
  const valid = reflection.boundGlobals.every(isShaderReflectionBoundGlobal);
  if (valid && Object.isFrozen(reflection) && isDeepFrozenJson(reflection))
    frozenShaderReflections.add(reflection);
  return valid;
}

const SHADER_STAGES: ReadonlySet<unknown> = new Set(['vertex', 'fragment', 'compute']);

/** Deeply frozen tables that already passed. */
const frozenShaderEntryPointReads = new WeakSet<object>();

function validShaderEntryEffects(effects: Record<string, unknown>, stage: unknown): boolean {
  if (
    typeof effects.mayDiscard !== 'boolean' ||
    typeof effects.writesDepth !== 'boolean' ||
    typeof effects.writesSampleMask !== 'boolean' ||
    typeof effects.writesStorage !== 'boolean' ||
    (stage !== 'fragment' &&
      (effects.mayDiscard || effects.writesDepth || effects.writesSampleMask))
  )
    return false;
  return true;
}

function isShaderConsumerGlobals(value: unknown): value is readonly ShaderConsumerGlobal[] {
  if (!Array.isArray(value)) return false;
  const identities = new Set<string>();
  return value.every((global: unknown) => {
    if (!isReflectionRecord(global)) return false;
    let identity: string;
    if (global.kind === 'bound') {
      if (!isNonNegativeLayoutInteger(global.group) || !isNonNegativeLayoutInteger(global.binding))
        return false;
      identity = `bound:${global.group}:${global.binding}`;
    } else if (global.kind === 'unbound') {
      if (!isNonEmptyString(global.name) || !isNonEmptyString(global.addressSpace)) return false;
      identity = `unbound:${global.addressSpace}:${global.name}`;
    } else return false;
    if (identities.has(identity)) return false;
    identities.add(identity);
    return true;
  });
}

function isShaderValueMemberReads(value: unknown): value is ShaderValueMemberReads {
  if (
    !isReflectionRecord(value) ||
    value.schemaVersion !== 'shader-value-member-reads/1' ||
    !Array.isArray(value.structs)
  )
    return false;
  const identities = new Set<string>();
  return value.structs.every((candidate: unknown) => {
    if (
      !isReflectionRecord(candidate) ||
      !isShaderReflectionTypeDescriptor(candidate.typeDescriptor) ||
      candidate.typeDescriptor.kind !== 'struct'
    )
      return false;
    const identity = JSON.stringify(candidate.typeDescriptor);
    if (identities.has(identity)) return false;
    identities.add(identity);
    const names = new Set(candidate.typeDescriptor.members.map((member) => member.name));
    if (
      candidate.fields !== undefined &&
      (!Array.isArray(candidate.fields) ||
        candidate.fields.some((field: unknown) => typeof field !== 'string' || !names.has(field)) ||
        new Set(candidate.fields).size !== candidate.fields.length)
    )
      return false;
    return (
      candidate.consumerGlobals === undefined || isShaderConsumerGlobals(candidate.consumerGlobals)
    );
  });
}

export function isShaderEntryPointReads(value: unknown): value is readonly ShaderEntryPointReads[] {
  if (!Array.isArray(value)) return false;
  if (frozenShaderEntryPointReads.has(value)) return true;
  let frozen = Object.isFrozen(value);
  const identities = new Set<string>();
  const valid = value.every((entry: unknown) => {
    if (entry === null || typeof entry !== 'object') return false;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.name !== 'string' ||
      row.name.length === 0 ||
      !SHADER_STAGES.has(row.stage) ||
      !Array.isArray(row.bindings) ||
      (row.valueReads !== undefined && !isShaderValueMemberReads(row.valueReads))
    )
      return false;
    if (row.effects !== undefined) {
      if (row.effects === null || typeof row.effects !== 'object') return false;
      const effects = row.effects as Record<string, unknown>;
      if (!validShaderEntryEffects(effects, row.stage)) return false;
      frozen &&= Object.isFrozen(effects);
    }
    const identity = `${row.stage}:${row.name}`;
    if (identities.has(identity)) return false;
    identities.add(identity);
    frozen &&= Object.isFrozen(row) && Object.isFrozen(row.bindings);
    frozen &&= row.valueReads === undefined || isDeepFrozenJson(row.valueReads);
    const coordinates = new Set<string>();
    return row.bindings.every((binding: unknown) => {
      if (binding === null || typeof binding !== 'object') return false;
      const read = binding as Record<string, unknown>;
      if (
        !Number.isSafeInteger(read.group) ||
        Number(read.group) < 0 ||
        !Number.isSafeInteger(read.binding) ||
        Number(read.binding) < 0 ||
        (read.fields !== undefined &&
          (!Array.isArray(read.fields) ||
            read.fields.some((field: unknown) => typeof field !== 'string' || field.length === 0) ||
            new Set(read.fields).size !== read.fields.length))
      )
        return false;
      const coordinate = `${read.group}:${read.binding}`;
      if (coordinates.has(coordinate)) return false;
      coordinates.add(coordinate);
      frozen &&=
        Object.isFrozen(read) && (read.fields === undefined || Object.isFrozen(read.fields));
      return true;
    });
  });
  if (valid && frozen) frozenShaderEntryPointReads.add(value);
  return valid;
}

/** Semantic roles of Engine programs; source delivery never infers them by compiling WGSL. */
export const SHADER_BUILTIN_ROLES = [
  'pbr',
  'pbrSkin',
  'unlit',
  'shadowCaster',
  'tonemap',
  'motionBlur',
  'taaResolve',
  'iblEquirect',
  'iblIrradiance',
  'iblPrefilter',
  'iblBrdfLut',
  'probeBackground',
  'fxaa',
  'skybox',
  'bloomHorizontal',
  'bloomVertical',
  'bloomComposite',
  'gtaoCompute',
  'ssao',
] as const;
export type ShaderBuiltinRole = (typeof SHADER_BUILTIN_ROLES)[number];
export function isShaderBuiltinRole(value: unknown): value is ShaderBuiltinRole {
  return typeof value === 'string' && (SHADER_BUILTIN_ROLES as readonly string[]).includes(value);
}

export interface ManifestEntry {
  readonly role?: ShaderBuiltinRole;
  /** Stable publisher-selected identity for named engine utility entries. */
  readonly identifier?: string;
  /** Exact boolean compiler defines selected for this published entry. */
  readonly defines?: Readonly<Record<string, boolean>>;
  readonly entryPoints?: readonly ShaderEntryPointReads[];
  /** Naga reflection for this exact WGSL artifact; consumers derive host ABI from it. */
  readonly reflection?: ShaderReflection;
  /** Content identity of the exact admitted source fragment sequence. */
  readonly sourceDigest?: string;
  /** Compiler identity associated with this exact artifact and reflection. */
  readonly compilerProfile?: ShaderCompilerProfile;
  /** Source-level facts not representable in Naga's type/layout reflection. */
  readonly programContract?: ShaderProgramContract;
  readonly hash: string;
  readonly wgsl: string;
  readonly glsl: string | undefined;
  readonly bindings: string;
}

/** Shader compile-time error-code closed union — 7 members. */
export type ShaderErrorCode =
  | 'shader-compile-failed'
  | 'compiler-init-failed'
  | 'manifest-malformed'
  | 'shader-not-found'
  | 'shader-import-not-found'
  | 'shader-circular-import'
  | 'shader-define-conflict'
  | 'material-schema-mismatch'
  | 'material-shader-not-found'
  | 'material-param-type-mismatch'
  | 'material-param-unknown'
  | 'material-param-missing-required'
  | 'material-shader-binding-mismatch';

/** Detail for the `shader-import-not-found` path. */
export interface ShaderImportNotFoundDetail {
  readonly code: 'shader-import-not-found';
  readonly importPath: string;
  readonly fromModuleId: string;
  readonly offset?: number;
}

/** Detail for the `shader-circular-import` path. */
export interface ShaderCircularImportDetail {
  readonly code: 'shader-circular-import';
  readonly cycle: readonly string[];
}

/** Detail for the `shader-define-conflict` path. */
export interface ShaderDefineConflictDetail {
  readonly code: 'shader-define-conflict';
  readonly defineName: string;
  readonly sites: readonly { readonly moduleId: string }[];
}

/** Detail for the `shader-compile-failed` path). */
export interface ShaderCompileFailedDetail {
  readonly code: 'shader-compile-failed';
  readonly compilerMessages: readonly GPUCompilationMessage[];
  readonly reason?: string;
}

/** Detail for the `compiler-init-failed` path). */
export interface ShaderInitFailedDetail {
  readonly code: 'compiler-init-failed';
  readonly reason?: string;
}

/** Detail for the `manifest-malformed` path). */
export interface ShaderManifestMalformedDetail {
  readonly code: 'manifest-malformed';
  readonly reason?: string;
}

/** Detail for `material-schema-mismatch` — paramSchema vs BGL mismatch at build-time. */
export interface MaterialSchemaMismatchDetail {
  readonly code: 'material-schema-mismatch';
  readonly mismatchKind: 'schema-extra' | 'shader-extra' | 'type-mismatch' | 'bg-overflow';
  readonly materialShaderPath: string;
  readonly expectedParam?: string;
  readonly actualBinding?: number;
  readonly actualCount?: number;
  readonly maxAllowed?: number;
  /** Byte-budget facts for a scene-index row overflow or layout mismatch. */
  readonly expectedBytes?: number;
  readonly availableBytes?: number;
  readonly owner?: string;
}

/**
 * Detail for `material-shader-not-found` — ShaderRegistry lookup miss.
 */
export interface MaterialShaderNotFoundDetail {
  readonly code: 'material-shader-not-found';
  readonly identifier: string;
  /** Registered identifiers at lookup time, for enumeration without parsing `expected`. */
  readonly registeredShaderIds: readonly string[];
}

export interface MaterialParamTypeMismatchDetail {
  readonly code: 'material-param-type-mismatch';
  readonly paramName: string;
  readonly expectedType: string;
  readonly actualValue: unknown;
}

/** Detail for `material-param-unknown` — material values contain a key not in paramSchema. */
export interface MaterialParamUnknownDetail {
  readonly code: 'material-param-unknown';
  readonly paramName: string;
}

/** Detail for `material-param-missing-required` — material values miss a key that paramSchema declares without a default. */
export interface MaterialParamMissingRequiredDetail {
  readonly code: 'material-param-missing-required';
  readonly paramName: string;
}

/** Detail for `material-shader-binding-mismatch` — vite-plugin-shader build-time single-direction superset gate. */
export interface MaterialShaderBindingMismatchDetail {
  readonly code: 'material-shader-binding-mismatch';
  readonly mismatchKind: 'binding-missing' | 'binding-type-mismatch';
  readonly materialShaderPath: string;
  readonly expected: BindGroupLayoutEntry;
  readonly actual?: BindGroupLayoutEntry;
  readonly expectedParam: string;
}

/** Discriminated union of the 6 typed `.detail` variants keyed on `code`. */
export type ShaderErrorDetail =
  | ShaderImportNotFoundDetail
  | ShaderCircularImportDetail
  | ShaderDefineConflictDetail
  | ShaderCompileFailedDetail
  | ShaderInitFailedDetail
  | ShaderManifestMalformedDetail
  | MaterialSchemaMismatchDetail
  | MaterialShaderNotFoundDetail
  | MaterialParamTypeMismatchDetail
  | MaterialParamUnknownDetail
  | MaterialParamMissingRequiredDetail
  | MaterialShaderBindingMismatchDetail;

/** Bind group layout descriptor — shape-aligned with `Pick<GPUBindGroupLayoutDescriptor, 'entries' | 'label'>`. */
export interface BindGroupLayoutDescriptor {
  readonly label?: string | undefined;
  readonly entries: readonly BindGroupLayoutEntry[];
}

/** Single bind group layout entry — shape-aligned with `@webgpu/types.GPUBindGroupLayoutEntry`. */
export interface BindGroupLayoutEntry {
  readonly binding: GPUIndex32;
  readonly visibility: GPUShaderStageFlags;
  readonly buffer?: GPUBufferBindingLayout | undefined;
  readonly sampler?: GPUSamplerBindingLayout | undefined;
  readonly texture?: GPUTextureBindingLayout | undefined;
  readonly storageTexture?: GPUStorageTextureBindingLayout | undefined;
  readonly externalTexture?: GPUExternalTextureBindingLayout | undefined;
}

/** Handle for a running remote eval server. */
export interface RemoteHandle {
  /** Server listen port (number). Non-zero when the server is running. */
  readonly port: number;
  /** Tear down the server. Returns a Promise that resolves once the WS
   *  server has closed all connections. */
  close(): Promise<void>;
}

/** Closed `RemoteErrorCode` union — 5 members. */
export type RemoteErrorCode =
  | 'script-syntax-error'
  | 'script-runtime-error'
  | 'server-startup-failed'
  | 'server-not-running'
  | 'eval-result-not-serializable';

/** Structural shape of a forgeax remote error. */
export interface RemoteError extends Error {
  readonly code: RemoteErrorCode;
  readonly expected: string;
  readonly hint: string;
  /** Optional discriminated detail payload. */
  readonly detail?: RemoteErrorDetail;
}

/** Discriminated detail union for {@link RemoteError}. */
export type RemoteErrorDetail = EvalResultNotSerializableDetail;

/** `eval-result-not-serializable` discriminator variant. */
export interface EvalResultNotSerializableDetail {
  readonly code: 'eval-result-not-serializable';
  readonly shape: 'bigint' | 'cyclic-object' | 'unsupported';
}

/** Closed `MetricErrorCode` union — 4 members. */
export type MetricErrorCode = MetricError['code'];

export interface MetricLegacyDetail {
  readonly stage?: undefined;
}

/** Detail shape exclusive to the `'pixel-parity-threshold-exceeded'` path. */
export interface ParityThresholdDetail {
  readonly diffPixelCount: number;
  readonly diffPercent: number;
  readonly maxChannelDelta: number;
  readonly threshold: number;
  readonly perPixelThreshold: number;
}

/** Detail shape exclusive to the `'pixel-parity-capture-failed'` path. */
export interface ParityCaptureDetail {
  readonly stage: 'chromium-launch' | 'vite-preview' | 'pixel-readback' | 'size-mismatch' | 'diff';
  readonly leftSize?: number;
  readonly rightSize?: number;
  readonly cause?: string;
}

/** Non-optional detail projection carried by `MetricError`. */
export type MetricErrorDetail = NonNullable<MetricError['detail']>;

/** Structural shape of a forgeax metric error. */
export type MetricError =
  | (MetricErrorBase & {
      readonly code:
        | 'metric-not-declared'
        | 'metric-kind-unknown'
        | 'metric-status-not-ok'
        | 'metric-schema-malformed';
      readonly detail?: MetricLegacyDetail | undefined;
    })
  | (MetricErrorBase & {
      readonly code: 'pixel-parity-threshold-exceeded';
      readonly detail: ParityThresholdDetail;
    })
  | (MetricErrorBase & {
      readonly code: 'pixel-parity-capture-failed';
      readonly detail: ParityCaptureDetail;
    });

interface MetricErrorBase {
  readonly expected: string;
  readonly hint: string;
}

/** Metadata sub-structure carried by `PackIndexEntry` rows of `kind: 'texture'`. */

/** Asset compression strategy — closed literal union. */
export type AssetCompression = 'none' | 'zstd' | 'basis-etc1s' | 'basis-uastc' | 'basis-uastc-hdr';

export interface ImageMetadata {
  readonly kind: 'texture';
  readonly width?: number;
  readonly height?: number;
  readonly format: GPUTextureFormat;
  readonly colorSpace: 'srgb' | 'linear';
  readonly mipmap: boolean;
  /** Build-time compression strategy used for this image artefact. `undefined` for legacy assets. */
  readonly compression?: AssetCompression;
  /** Sidecar control-plane request for the offline texture encoder. */
  readonly compressionMode?: 'auto' | 'etc1s' | 'uastc' | 'none';
  /** Optional asset-owned cooked-payload target dimension. */
  readonly downscaleMaxDimension?: number;
}

export type {
  AssetAuthoringCapability,
  AssetAuthoringUnavailableReason,
  AssetBindingCapability,
  AssetBindingTarget,
  AssetPlacementCapability,
  AssetRelation,
  AssetRelationPolicy,
  AssetRelationType,
  AssetSubjectRef,
  AssetSubjectType,
  CatalogDiagnostic,
  CatalogDiagnosticCause,
  CatalogDiagnosticSeverity,
  CatalogLifecycle,
  CatalogOperationDescriptor,
  CatalogOperationName,
  CatalogOperations,
  CatalogProjection,
  CatalogProjectionInput,
  CatalogSubject,
  CookExecution,
  ImportedOutputDeclaration,
  KindChange,
  MatchConflict,
  ProducerContractDiagnostic,
  ProducerContractErrorCode,
  ProducerContractResult,
  ProviderProvenance,
  ResourceRevision,
  ScenePublicationFence,
  SourceOverrideDescriptor,
  SourceOverrideDiagnostic,
  SourceOverrideErrorCode,
  SourceOverrideMap,
  SourceOverridePayload,
  SourceOverrideValidationResult,
  TopologyConflictReason,
  TopologyDiff,
  TopologyPreserved,
  UiAuthoringCapability,
  UiAuthoringProjection,
} from './asset-producer';
export {
  authoringCapabilityForAssetKind,
  canonicalizeSourceOverrides,
  catalogOperationsFor,
  isCatalogProjectionValid,
  MESH_MATERIAL_SLOT_SOURCE_OVERRIDE_PAYLOAD_SCHEMA,
  validateSourceOverrideMap,
} from './asset-producer';
/** One row in the pack-index catalog (`pack-index.json` for build path, `/__pack/index` JSON response for dev path). */
export type {
  AssetPublicationEnvelope,
  AssetPublicationEvidenceUsage,
  AssetPublicationExternalEvidence,
  AssetPublicationFailure,
  AssetPublicationFailureStage,
  AssetPublicationLocator,
  AssetPublicationOutput,
  AssetPublicationReceipt,
  AssetPublicationRecovery,
  CatalogDelta,
  CatalogDeltaValidationError,
  CatalogEntry,
  CatalogEntry as PackIndexEntry,
  CatalogRevisionPoint,
  CatalogRevisionWindow,
} from './catalog';
export {
  catalogDeltaDigest,
  catalogEntryDigest,
  checkCatalogRevisionContinuity,
  validateCatalogDelta,
} from './catalog';

/** One row in the inspector's `assets[]` snapshot (JSON-RPC over WS). */
export interface InspectEntry {
  readonly guid: string;
  /** Asset kind discriminant string (e.g. `'mesh'`, `'texture'`, `'scene'`). */
  readonly kind: string;
  /** Display name resolved by resolveName (empty string is legal). */
  readonly name: string;
}

/** Snapshot returned by `AssetRegistry.inspect()` -- the inspector root. */
export interface InspectSnapshot {
  readonly assets: ReadonlyArray<InspectEntry>;
}

/** Keyed SceneAsset parse failure context. */
export interface ParseErrorDetail {
  /** Keyed SceneAsset context. */
  readonly entityKey: string;
  readonly component: string;
  readonly field: string;
  readonly index: number;
  readonly refsLength: number;
}

/** Device texture-compression capabilities the transcode target selector reads. */
export interface TranscodeCaps {
  readonly bc: boolean;
  readonly etc2: boolean;
  readonly astc: boolean;
}

export * from './import.js';
export {
  MAX_SHADOW_CAPSULES_PER_SKELETON,
  parseShadowCapsuleSet,
  SHADOW_CAPSULE_STRIDE,
} from './media-contracts.js';

/** Per-Renderer metrics counter API. */
export interface EngineMetrics {
  /** Bump the counter for `name` by 1. */
  increment(name: string): void;
  /** Read all counters as an immutable `Readonly<Record<string, number>>`. */
  snapshot(): Readonly<Record<string, number>>;
  /** Drop every counter back to 0 (counter rows physically removed). */
  reset(): void;
}

// inspector-client is Node-only (imports 'ws'); consume via
//   import { ... } from '@forgeax/engine-types/inspector-client'
