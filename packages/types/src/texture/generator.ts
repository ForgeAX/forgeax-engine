import { isNonEmptyString, isNonNegInt, isPosInt } from '../_guards.js';
import { AssetError } from '../asset-error-contracts.js';
import { err, ok, type Result } from '../result.js';
import type {
  ShaderReflectionBoundGlobal,
  ShaderReflectionMember,
  ShaderReflectionTypeDescriptor,
} from '../runtime-contracts.js';
import { isShaderReflection, type ManifestEntry } from '../runtime-contracts.js';
import { sha256 } from '../sha256.js';
import type {
  CustomTextureMipPolicy,
  TextureAsset,
  TextureMipPolicy,
  TextureShape,
} from './asset.js';
import { mipDimension, numMipLevels } from './mips.js';

export type GpuTextureMipFilter =
  | 'box'
  | 'gaussian'
  | 'normal-roughness'
  | { readonly kind: 'sharpen'; readonly strength: number };

export interface GeneratedTextureDescriptor {
  readonly shape: TextureShape;
  readonly format: GPUTextureFormat;
  readonly colorSpace: 'srgb' | 'linear';
  readonly mipFilter?: GpuTextureMipFilter;
  readonly mips: Exclude<TextureMipPolicy, { readonly kind: 'packed' }> | CustomTextureMipPolicy;
}

export type TextureGenerationRead =
  | { readonly kind: 'input'; readonly name: string }
  | { readonly kind: 'local'; readonly name: string; readonly mipLevel?: number };

export interface TextureGenerationRasterPass {
  readonly kind: 'raster';
  /** Destination mip shared by the pass attachments. Omitted means mip zero. */
  readonly mipLevel?: number;
  readonly program: {
    readonly module: string;
    readonly fragmentEntry: string;
    /** Optional inline WGSL fragment body for runtime-created generators without Pack cooking. */
    readonly wgsl?: string;
  };
  readonly reads: Readonly<Record<string, TextureGenerationRead>>;
  readonly writes: readonly string[];
}

/** Evaluate a WGSL volumeValue function over a 3D r8unorm (f32) or rgba8unorm (vec4<f32>) target. */
export interface TextureGenerationVolumePass {
  readonly kind: 'compute-volume';
  readonly program: { readonly module: string };
  readonly reads: Readonly<Record<string, never>>;
  readonly writes: readonly [string];
}

export type TextureGenerationPass = TextureGenerationRasterPass | TextureGenerationVolumePass;

export const TEXTURE_GENERATOR_VOLUME_ENTRY = 'cs_generator_volume';

export interface TextureGeneratorPrograms {
  readonly compilerFingerprint: string;
  readonly passes: readonly (
    | {
        readonly module: string;
        readonly fragmentEntry: string;
        readonly colorFormats: readonly GPUTextureFormat[];
      }
    | { readonly module: string; readonly computeEntry: typeof TEXTURE_GENERATOR_VOLUME_ENTRY }
  )[];
  readonly entries: readonly ManifestEntry[];
}

/** Durable GPU work description. Generated pixels are never part of this payload. */
export interface TextureGeneratorAsset {
  readonly kind: 'texture-generator';
  readonly programs?: TextureGeneratorPrograms;
  readonly values: Readonly<Record<string, number | readonly number[]>>;
  readonly inputs: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, GeneratedTextureDescriptor>>;
  readonly transient: Readonly<
    Record<
      string,
      Pick<GeneratedTextureDescriptor, 'shape' | 'format'> & {
        readonly mips?: CustomTextureMipPolicy;
      }
    >
  >;
  readonly passes: readonly TextureGenerationPass[];
}

export interface GeneratedTextureSource {
  readonly kind: 'generated';
  readonly generator: string;
  readonly output: string;
}

/** GPU-only texture identity; pixels and mip levels belong to its consuming Renderer. */
export interface GpuTextureAsset extends GeneratedTextureDescriptor {
  readonly kind: 'gpu-texture';
  readonly source: GeneratedTextureSource;
}

/** Texture assets accepted by GPU sampling consumers. CPU image APIs retain TextureAsset. */
export type SampledTextureAsset = TextureAsset | GpuTextureAsset;

export function isGpuTextureAsset(asset: { readonly kind: string }): asset is GpuTextureAsset {
  return asset.kind === 'gpu-texture';
}

const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const MAX_PARAMETER_WORDS = 65536 / 4;
const NAME = /^[a-z][a-z0-9_-]*$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORMATS = new Set([
  'rgba8unorm',
  'rgba8unorm-srgb',
  'rgba16float',
  'r8unorm',
  'r16float',
  'r32float',
]);
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
  Object.values(Object.getOwnPropertyDescriptors(v)).every((d) => Object.hasOwn(d, 'value'));

function invalid(expected: string): Result<never, AssetError> {
  return err(
    new AssetError({
      code: 'asset-invalid-value',
      expected,
      hint: 'repair the texture-generator graph, publish its complete dependency closure, and retry',
    }),
  );
}

/** Pure admission; device-specific limits are checked before GPU allocation. */
export function validateTextureGenerator(
  value: unknown,
  requirePrograms = false,
): Result<TextureGeneratorAsset, AssetError> {
  if (
    !object(value) ||
    !only(value, ['kind', 'programs', 'values', 'inputs', 'outputs', 'transient', 'passes']) ||
    value.kind !== 'texture-generator' ||
    !object(value.values) ||
    !object(value.inputs) ||
    !object(value.outputs) ||
    !object(value.transient) ||
    !Array.isArray(value.passes)
  )
    return invalid(
      'a serializable texture-generator with values, inputs, outputs, transient and passes',
    );
  const parameters = validateParameters(value.values, value.inputs);
  if (!parameters.ok) return parameters;
  const resources = collectResources(value.outputs, value.transient);
  if (!resources.ok) return resources;
  if (
    Object.keys(value.outputs).length === 0 ||
    resources.value.size > 64 ||
    value.passes.length === 0 ||
    value.passes.length > 32
  )
    return invalid('one or more outputs, at most 64 resources and 1..32 generation passes');
  const passes = validatePasses(value.passes, value.inputs, value.outputs, resources.value);
  if (!passes.ok) return passes;
  if (requirePrograms || value.programs !== undefined) {
    const programs = validateProgramClosure(
      value as unknown as TextureGeneratorAsset,
      resources.value,
    );
    if (!programs.ok) return programs;
  }
  return ok(value as unknown as TextureGeneratorAsset);
}

function validateParameters(
  values: Record<string, unknown>,
  inputs: Record<string, unknown>,
): Result<void, AssetError> {
  const validValue = (v: unknown) =>
    typeof v === 'number'
      ? Number.isFinite(v)
      : Array.isArray(v) &&
        v.length >= 1 &&
        v.length <= MAX_PARAMETER_WORDS &&
        Array.from(v).every((n) => typeof n === 'number' && Number.isFinite(n));
  if (
    !Object.entries(values).every(
      ([k, v]) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) &&
        !['_textureSize', '_textureLayer'].includes(k) &&
        validValue(v),
    ) ||
    !Object.entries(inputs).every(([k, v]) => NAME.test(k) && typeof v === 'string' && GUID.test(v))
  )
    return invalid('finite numeric parameters and named texture/sampler GUID inputs');
  return ok(undefined);
}

function validateOutputMipFilter(descriptor: Record<string, unknown>): Result<void, AssetError> {
  const filter = descriptor.mipFilter;
  if (filter === undefined) return ok(undefined);
  const generated = object(descriptor.mips) && descriptor.mips.kind === 'generate';
  if (
    (filter === 'box' && (!object(descriptor.mips) || descriptor.mips.kind !== 'custom')) ||
    (generated &&
      (filter === 'gaussian' ||
        (filter === 'normal-roughness' && descriptor.format === 'rgba8unorm') ||
        (object(filter) &&
          only(filter, ['kind', 'strength']) &&
          filter.kind === 'sharpen' &&
          typeof filter.strength === 'number' &&
          Number.isInteger(filter.strength) &&
          filter.strength >= 0 &&
          filter.strength <= 10)))
  )
    return ok(undefined);
  return invalid('a built-in mip filter with a compatible generated output and valid parameters');
}

const ALPHA_COVERAGE_GENERATED_FORMATS = new Set<string>([
  'rgba8unorm',
  'rgba8unorm-srgb',
  'rgba16float',
]);

const OUTPUT_MIPS_EXPECTATION =
  'none, generate, or bounded custom output mips and optional custom transient mips';

function validateGeneratedOutputMips(
  mips: Record<string, unknown>,
  target: TextureShape,
  format: unknown,
): Result<void, AssetError> {
  if (mips.kind === 'none') {
    return only(mips, ['kind']) ? ok(undefined) : invalid(OUTPUT_MIPS_EXPECTATION);
  }
  if (!only(mips, ['kind', 'alphaCoverageThreshold'])) return invalid(OUTPUT_MIPS_EXPECTATION);
  const t = mips.alphaCoverageThreshold;
  if (t === undefined) return ok(undefined);
  const validRange = typeof t === 'number' && Number.isFinite(t) && t > 0 && t < 1;
  const validShape = target.viewDimension === '2d' || target.viewDimension === '2d-array';
  if (!validRange || !validShape || !ALPHA_COVERAGE_GENERATED_FORMATS.has(String(format))) {
    return invalid('alphaCoverageThreshold in (0, 1) on a 2D/2D-array RGBA generated texture');
  }
  return ok(undefined);
}

function validateGenerationMips(
  descriptor: Record<string, unknown>,
  output: boolean,
): Result<void, AssetError> {
  const { mips } = descriptor;
  const target = descriptor.shape as unknown as TextureShape;
  if (object(mips) && mips.kind === 'custom') {
    if (
      !only(mips, ['kind', 'levelCount']) ||
      !isPosInt(mips.levelCount) ||
      mips.levelCount > numMipLevels(target.extent) ||
      target.viewDimension === '3d'
    )
      return invalid('a finite custom mip count within the 2D target extent');
    return ok(undefined);
  }
  if (output) {
    if (!object(mips) || (mips.kind !== 'none' && mips.kind !== 'generate'))
      return invalid(OUTPUT_MIPS_EXPECTATION);
    return validateGeneratedOutputMips(mips, target, descriptor.format);
  }
  return mips === undefined ? ok(undefined) : invalid(OUTPUT_MIPS_EXPECTATION);
}

function collectResources(
  outputs: Record<string, unknown>,
  transient: Record<string, unknown>,
): Result<Map<string, Record<string, unknown>>, AssetError> {
  const resources = new Map<string, Record<string, unknown>>();
  for (const [name, descriptor] of [...Object.entries(outputs), ...Object.entries(transient)]) {
    const output = Object.hasOwn(outputs, name);
    if (
      !NAME.test(name) ||
      resources.has(name) ||
      !object(descriptor) ||
      !only(
        descriptor,
        output
          ? ['shape', 'format', 'colorSpace', 'mips', 'mipFilter']
          : ['shape', 'format', 'mips'],
      ) ||
      !object(descriptor.shape)
    )
      return invalid('distinct named output and transient descriptors');
    const shape = validateTargetShape(descriptor);
    if (!shape.ok) return shape;
    const mipPolicy = validateGenerationMips(descriptor, output);
    if (!mipPolicy.ok) return mipPolicy;
    if (output) {
      if (
        descriptor.colorSpace !== (String(descriptor.format).endsWith('-srgb') ? 'srgb' : 'linear')
      )
        return invalid('matching output format and color space');
      if (
        descriptor.shape.viewDimension === '3d' &&
        (descriptor.mips as { kind: string }).kind !== 'none'
      )
        return invalid('3D generation targets have one mip level');
      const filtering = validateOutputMipFilter(descriptor);
      if (!filtering.ok) return filtering;
    }
    resources.set(name, descriptor);
  }
  return ok(resources);
}

const subresource = (name: string, level: number) => `${name}/${level}`;

function validateRasterReads(
  current: TextureGenerationRasterPass,
  inputs: Record<string, unknown>,
  written: ReadonlySet<string>,
  level: number,
): Result<void, AssetError> {
  for (const [binding, read] of Object.entries(current.reads)) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding) ||
      !object(read) ||
      !only(read, read.kind === 'local' ? ['kind', 'name', 'mipLevel'] : ['kind', 'name']) ||
      typeof read.name !== 'string' ||
      (read.kind === 'input'
        ? !Object.hasOwn(inputs, read.name)
        : read.kind !== 'local' ||
          !validMipIndex(read.mipLevel) ||
          !written.has(subresource(read.name, read.mipLevel ?? 0)) ||
          ((read.mipLevel ?? 0) === level && current.writes.includes(read.name)))
    )
      return invalid(
        'reads of declared external inputs or previously written local targets without feedback',
      );
  }
  return ok(undefined);
}

function validatePasses(
  passes: readonly unknown[],
  inputs: Record<string, unknown>,
  outputs: Record<string, unknown>,
  resources: ReadonlyMap<string, Record<string, unknown>>,
): Result<void, AssetError> {
  const written = new Set<string>();
  const levels = (target: Record<string, unknown> | undefined) =>
    target !== undefined && object(target.mips) && target.mips.kind === 'custom'
      ? (target.mips.levelCount as number)
      : 1;
  for (const pass of passes) {
    const admitted = validatePassShape(pass, resources);
    if (!admitted.ok) return admitted;
    const current = admitted.value;
    if (current.kind === 'compute-volume') {
      const name = current.writes[0];
      const target = resources.get(name);
      if (
        !Object.hasOwn(outputs, name) ||
        (target?.format !== 'r8unorm' && target?.format !== 'rgba8unorm') ||
        (target.shape as TextureShape).viewDimension !== '3d'
      )
        return invalid('one published 3D r8unorm or rgba8unorm output for a volume compute pass');
      written.add(subresource(name, 0));
      continue;
    }
    const level = current.mipLevel ?? 0;
    const shapeAt = (name: string) =>
      textureGenerationMipShape(resources.get(name)?.shape as TextureShape, level);
    const shape = JSON.stringify(shapeAt(current.writes[0] as string));
    if (
      !current.writes.every(
        (name) => level < levels(resources.get(name)) && JSON.stringify(shapeAt(name)) === shape,
      )
    )
      return invalid('in-range raster target mips with equal attachment extents and layers');
    const reads = validateRasterReads(current, inputs, written, level);
    if (!reads.ok) return reads;
    for (const name of current.writes) written.add(subresource(name, level));
  }
  for (const name of Object.keys(outputs)) {
    for (let level = 0; level < levels(resources.get(name)); level++)
      if (!written.has(subresource(name, level)))
        return invalid('every published output mip fully written before sampling');
  }
  return ok(undefined);
}

/** Shape seen by a generator pass whose destination selects one mip. */
export function textureGenerationMipShape(shape: TextureShape, level: number): TextureShape {
  if (level === 0) return shape;
  const extent = {
    ...shape.extent,
    width: mipDimension(shape.extent.width, level),
    height: mipDimension(shape.extent.height, level),
  };
  return { ...shape, extent } as TextureShape;
}

function validMipIndex(level: unknown): level is number | undefined {
  return level === undefined || isNonNegInt(level);
}

function representable(number: unknown, scalarKind: string): boolean {
  return (
    typeof number === 'number' &&
    Number.isFinite(number) &&
    (['Float', 'float', 'f32'].includes(scalarKind) ||
      (['Uint', 'uint', 'u32'].includes(scalarKind) &&
        Number.isInteger(number) &&
        number >= 0 &&
        number <= 0xffffffff) ||
      (['Sint', 'sint', 'i32'].includes(scalarKind) &&
        Number.isInteger(number) &&
        number >= -0x80000000 &&
        number <= 0x7fffffff))
  );
}

/** Host and renderer agree on the layout of a generator's flat numeric parameters. */
export function textureGeneratorParameterLayout(type: ShaderReflectionTypeDescriptor):
  | {
      readonly components: number;
      readonly count: number;
      readonly stride: number;
      readonly scalarKind: string;
    }
  | undefined {
  const array = type.kind === 'array' ? type : undefined;
  if (array !== undefined && array.size.kind !== 'constant') return undefined;
  const item = array?.element ?? type;
  if ((item.kind !== 'scalar' && item.kind !== 'vector') || item.width !== 4) return undefined;
  return {
    components: item.kind === 'vector' ? item.components : 1,
    count: array?.size.kind === 'constant' ? array.size.count : 1,
    stride: array?.stride ?? item.byteSize,
    scalarKind: item.scalarKind,
  };
}

function validateParameter(
  member: ShaderReflectionMember,
  values: TextureGeneratorAsset['values'],
): Result<void, AssetError> {
  const layout = textureGeneratorParameterLayout(member.typeDescriptor);
  const parameter =
    member.name === '_textureSize'
      ? [1, 1]
      : member.name === '_textureLayer'
        ? 0
        : values[member.name];
  if (layout === undefined || parameter === undefined)
    return invalid(`a declared 32-bit scalar, vector or fixed array parameter ${member.name}`);
  const numbers = typeof parameter === 'number' ? [parameter] : parameter;
  if (!Array.isArray(numbers) || numbers.length !== layout.count * layout.components)
    return invalid(`matching parameter arity for ${member.name}`);
  if (!numbers.every((number) => representable(number, layout.scalarKind)))
    return invalid(`representable numeric parameter ${member.name}`);
  return ok(undefined);
}

function validateBindings(
  globals: readonly ShaderReflectionBoundGlobal[],
  pass: TextureGenerationPass,
  values: TextureGeneratorAsset['values'],
): Result<void, AssetError> {
  const bindings = new Set<string>();
  for (const global of globals) {
    if (global.group !== 0) return invalid('generator bindings in group 0');
    if (global.resourceKind === 'buffer' && global.addressSpace === 'uniform') {
      if (global.members === undefined || global.members.length === 0)
        return invalid('a reflected parameter struct');
      for (const member of global.members) {
        const valid = validateParameter(member, values);
        if (!valid.ok) return valid;
      }
    } else {
      if (
        global.name === undefined ||
        !Object.hasOwn(pass.reads, global.name) ||
        !(
          global.resourceKind === 'sampler' ||
          (global.resourceKind === 'texture' &&
            global.textureClass === 'sampled' &&
            ['2d', '2d-array'].includes(global.viewDimension ?? '2d'))
        )
      )
        return invalid('explicit read-only 2D texture/sampler bindings');
      bindings.add(global.name);
    }
  }
  if (!Object.keys(pass.reads).every((name) => bindings.has(name)))
    return invalid('only read bindings used by the selected fragment program');
  return ok(undefined);
}

function validatePrograms(
  entries: readonly unknown[],
): Result<Map<string, Record<string, unknown>>, AssetError> {
  const modules = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (
      !object(entry) ||
      typeof entry.identifier !== 'string' ||
      modules.has(entry.identifier) ||
      typeof entry.wgsl !== 'string' ||
      typeof entry.sourceDigest !== 'string' ||
      sha256(entry.wgsl) !== entry.sourceDigest ||
      !isShaderReflection(entry.reflection) ||
      typeof entry.bindings !== 'string'
    )
      return invalid('unique composed GPU programs with matching SHA-256 and validated reflection');
    modules.set(entry.identifier, entry);
  }
  return ok(modules);
}

function validateVolumeProgram(
  module: string,
  receipt: unknown,
  reflection: unknown,
): Result<void, AssetError> {
  if (
    !object(receipt) ||
    !only(receipt, ['module', 'computeEntry']) ||
    receipt.module !== module ||
    receipt.computeEntry !== TEXTURE_GENERATOR_VOLUME_ENTRY ||
    !isShaderReflection(reflection)
  )
    return invalid('a prepared volume compute program');
  const entry = reflection.entryPoints?.find(
    (point) => point.stage === 'compute' && point.name === TEXTURE_GENERATOR_VOLUME_ENTRY,
  );
  const packed = reflection.boundGlobals.find(
    (global) => global.group === 0 && global.binding === 0,
  );
  const extent = reflection.boundGlobals.find(
    (global) => global.group === 0 && global.binding === 1,
  );
  if (
    entry?.bindings.length !== 2 ||
    !entry.bindings.every((binding) => binding.group === 0 && binding.binding <= 1) ||
    packed?.resourceKind !== 'storage-buffer' ||
    packed.resourceAccess !== 'read-write' ||
    packed.elementType !== 'u32' ||
    packed.arrayLength !== undefined ||
    extent?.addressSpace !== 'uniform' ||
    extent.typeDescriptor?.kind !== 'vector' ||
    extent.typeDescriptor.scalarKind !== 'uint' ||
    extent.typeDescriptor.byteSize !== 16
  )
    return invalid('the packed output and extent bindings for the volume compute program');
  return ok(undefined);
}

function validateProgramPass(
  pass: TextureGenerationPass,
  receipt: unknown,
  modules: ReadonlyMap<string, Record<string, unknown>>,
  resources: ReadonlyMap<string, Record<string, unknown>>,
  values: TextureGeneratorAsset['values'],
): Result<void, AssetError> {
  const reflection = modules.get(pass.program.module)?.reflection;
  if (pass.kind === 'compute-volume')
    return validateVolumeProgram(pass.program.module, receipt, reflection);
  const formats = pass.writes.map((name) => resources.get(name)?.format);
  if (
    !object(receipt) ||
    receipt.module !== pass.program.module ||
    receipt.fragmentEntry !== pass.program.fragmentEntry ||
    JSON.stringify(receipt.colorFormats) !== JSON.stringify(formats)
  )
    return invalid('each pass matches its build-validated fragment output interface');
  const selected = isShaderReflection(reflection)
    ? reflection.entryPoints?.find(
        (e) => e.stage === 'fragment' && e.name === pass.program.fragmentEntry,
      )
    : undefined;
  if (
    !isShaderReflection(reflection) ||
    selected === undefined ||
    !reflection.entryPoints?.some((e) => e.stage === 'vertex' && e.name === 'vs_generator')
  )
    return invalid(
      'each generator pass resolved to a prepared full-screen vertex/fragment program',
    );
  const globals = reflection.boundGlobals.filter((global) =>
    selected.bindings.some(
      (binding) => binding.group === global.group && binding.binding === global.binding,
    ),
  );
  return validateBindings(globals, pass, values);
}

function validateProgramClosure(
  value: TextureGeneratorAsset,
  resources: ReadonlyMap<string, Record<string, unknown>>,
): Result<void, AssetError> {
  if (
    !object(value.programs) ||
    !isNonEmptyString(value.programs.compilerFingerprint) ||
    !Array.isArray(value.programs.entries) ||
    !Array.isArray(value.programs.passes) ||
    value.programs.passes.length !== value.passes.length
  )
    return invalid('build-prepared generator programs with executing compiler provenance');
  const admitted = validatePrograms(value.programs.entries);
  if (!admitted.ok) return admitted;
  const modules = admitted.value;
  for (let index = 0; index < value.passes.length; index++) {
    const valid = validateProgramPass(
      value.passes[index] as TextureGenerationPass,
      value.programs.passes[index],
      modules,
      resources,
      value.values,
    );
    if (!valid.ok) return valid;
  }
  return ok(undefined);
}

function validateTargetShape(descriptor: Record<string, unknown>): Result<void, AssetError> {
  const { shape } = descriptor;
  if (!object(shape)) return invalid('a target shape');
  const layered = shape.viewDimension === '2d-array' || shape.viewDimension === 'cube';
  if (
    !only(shape, ['viewDimension', 'extent']) ||
    !object(shape.extent) ||
    !only(
      shape.extent,
      layered
        ? ['width', 'height', 'layers']
        : shape.viewDimension === '3d'
          ? ['width', 'height', 'depth']
          : ['width', 'height'],
    ) ||
    !['2d', '2d-array', 'cube', '3d'].includes(String(shape.viewDimension))
  )
    return invalid('2D, 2D-array, cube or 3D generation targets');
  const dims = [
    shape.extent.width,
    shape.extent.height,
    ...(layered ? [shape.extent.layers] : []),
    ...(shape.viewDimension === '3d' ? [shape.extent.depth] : []),
  ];
  if (!dims.every(isPosInt) || !FORMATS.has(String(descriptor.format)))
    return invalid('positive integer extents and supported uncompressed generation formats');
  if (
    shape.viewDimension === 'cube' &&
    (shape.extent.layers !== 6 || shape.extent.width !== shape.extent.height)
  )
    return invalid('square 6-layer cube generation targets');
  return ok(undefined);
}

function hasPublishedGenerationModule(program: unknown): program is Record<string, unknown> {
  return object(program) && isNonEmptyString(program.module);
}

function isValidRasterProgram(program: Record<string, unknown>): boolean {
  return (
    only(program, ['module', 'fragmentEntry', 'wgsl']) &&
    typeof program.fragmentEntry === 'string' &&
    program.fragmentEntry.length > 0 &&
    (program.wgsl === undefined || isNonEmptyString(program.wgsl))
  );
}

function validatePassShape(
  pass: unknown,
  resources: ReadonlyMap<string, unknown>,
): Result<TextureGenerationPass, AssetError> {
  if (
    !object(pass) ||
    !only(
      pass,
      pass.kind === 'raster'
        ? ['kind', 'program', 'reads', 'writes', 'mipLevel']
        : ['kind', 'program', 'reads', 'writes'],
    ) ||
    !hasPublishedGenerationModule(pass.program) ||
    !object(pass.reads) ||
    !Array.isArray(pass.writes) ||
    pass.writes.length === 0 ||
    new Set(pass.writes).size !== pass.writes.length ||
    !Array.from(pass.writes).every((n) => typeof n === 'string' && resources.has(n))
  )
    return invalid('generation passes with a published module and distinct declared targets');
  if (
    pass.kind === 'compute-volume' &&
    only(pass.program, ['module']) &&
    Object.keys(pass.reads).length === 0 &&
    pass.writes.length === 1
  )
    return ok(pass as unknown as TextureGenerationVolumePass);
  if (pass.kind === 'raster' && validMipIndex(pass.mipLevel) && isValidRasterProgram(pass.program))
    return ok(pass as unknown as TextureGenerationRasterPass);
  return invalid('a raster pass or one compute volume target with no external reads');
}
