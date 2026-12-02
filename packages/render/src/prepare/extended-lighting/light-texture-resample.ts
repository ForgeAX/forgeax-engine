import {
  type CompiledRenderGraph,
  type GraphTextureView,
  type ImportedBufferDescriptor,
  type ImportedTextureDescriptor,
  RenderGraphBuilder,
  type RenderGraphError,
  type RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import type {
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  ComputePipeline,
  RenderPipeline,
  RhiCommandEncoder,
  RhiDevice,
  Texture,
} from '@forgeax/engine-rhi';
import {
  RhiError,
  TEXTURE_COPY_BYTES_PER_ROW_ALIGNMENT,
  textureReadbackLayout,
} from '@forgeax/engine-rhi';
import {
  LIGHT_TEXTURE_RESAMPLE_COMPUTE_IDENTIFIER,
  LIGHT_TEXTURE_RESAMPLE_FRAGMENT_IDENTIFIER,
} from '@forgeax/engine-shader';
import {
  type AssetError,
  err,
  isShaderCompilerProfile,
  isShaderProgramContract,
  type ManifestEntry,
  mipDimension,
  ok,
  type Result,
  type ShaderColorTargetContract,
  type ShaderProgramContract,
  type ShaderReflectionBoundGlobal,
  type TextureAsset,
  textureCompressionFeature,
  textureFormatBlock,
} from '@forgeax/engine-types';
import { bgBuf, bgView } from '../../assembly/bgl-helpers';
import { writePackedTextureLevels } from '../../device/gpu-residency';
import { tryResult } from '../../gpu-resource';
import { GPU_SHADER_STAGE_COMPUTE, GPU_SHADER_STAGE_FRAGMENT } from '../../gpu-stage';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../../gpu-usage';
import type { PipelineBuilderShaderModuleFactory } from '../../pipeline-builder';
import { deriveRenderDataTexture } from '../../render-data';
import {
  COOKIE_MIP_LEVEL_COUNT,
  COOKIE_SLICE_CAPACITY,
  COOKIE_SLICE_MIP_CHAIN_BYTES,
  COOKIE_SLICE_SIZE,
} from './resources';

const WORKGROUP_SIZE = 8;
const PACKED_FORMAT = 'rgba8unorm';
const FLOAT_FORMAT = 'rgba32float';
const ROW_ALIGN_WORDS = TEXTURE_COPY_BYTES_PER_ROW_ALIGNMENT / Uint32Array.BYTES_PER_ELEMENT;
// Each RGBA8 channel becomes one f32 in the tightly packed compute chain.
const FLOAT_CHAIN_BYTES = COOKIE_SLICE_MIP_CHAIN_BYTES * Float32Array.BYTES_PER_ELEMENT;

type ResampleParamsAbi = Readonly<Record<keyof typeof PARAM_TYPES | 'byteSize', number>>;

interface PublishedResampleProgramAbi {
  readonly layout: PublishedLayoutDescriptor;
  readonly params: ResampleParamsAbi;
  readonly colorTargets: readonly ShaderColorTargetContract[];
  readonly publicationFormat: GPUTextureFormat;
}

type ResampleState = {
  readonly layout: BindGroupLayout;
  readonly wgsl: string;
} & (
  | {
      readonly execution: 'compute';
      readonly resample: ComputePipeline;
      readonly reduce: ComputePipeline;
    }
  | { readonly execution: 'fragment'; readonly pipeline: RenderPipeline }
);

type PublishedLayoutDescriptor = Parameters<RhiDevice['createBindGroupLayout']>[0];
interface PublishedResamplePrograms {
  readonly compute?: ManifestEntry | undefined;
  readonly fragment?: ManifestEntry | undefined;
}

interface LightTextureSliceResampleInput {
  readonly device: RhiDevice;
  readonly factory: PipelineBuilderShaderModuleFactory | undefined;
  readonly programs: PublishedResamplePrograms;
  readonly target: Texture;
  readonly slice: number;
  readonly asset: TextureAsset;
  /** Internal acceptance override; ordinary production selection is capability-derived. */
  readonly execution?: 'compute' | 'fragment';
  /** Acceptance-only buffer for the physical f32 levels; normal production omits it. */
  readonly intermediateReadback?: Buffer;
}

type RenderDataTexture = Extract<
  ReturnType<typeof deriveRenderDataTexture>,
  { readonly ok: true }
>['value'];

interface ResampleProgramSelection {
  readonly renderData: RenderDataTexture;
  readonly abi: PublishedResampleProgramAbi;
  readonly state: ResampleState;
}

const RESAMPLE_STATES = new WeakMap<RhiDevice, WeakMap<ManifestEntry, ResampleState>>();
function sourceDescriptorError(error: AssetError): RhiError {
  return RhiError.invalidDescriptor(
    `a light texture source whose block layout matches its shape (${error.expected})`,
    error.hint,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const PARAM_TYPES = {
  sourceSize: 'vec2<u32>',
  grayscale: 'u32',
  level: 'u32',
  viewportOrigin: 'vec2<u32>',
  outputSizeAndRowAlignWords: 'vec2<u32>',
} as const;
const PARAM_NAMES = Object.keys(PARAM_TYPES) as (keyof typeof PARAM_TYPES)[];

function reflectedParams(global: ShaderReflectionBoundGlobal): ResampleParamsAbi | undefined {
  const { span, members } = global;
  if (
    span === undefined ||
    !Number.isSafeInteger(span) ||
    span <= 0 ||
    members?.length !== PARAM_NAMES.length
  )
    return undefined;
  const offsets = {} as Record<keyof typeof PARAM_TYPES, number>;
  let end = 0;
  for (const member of [...members].sort((a, b) => a.offset - b.offset)) {
    const name = member.name as keyof typeof PARAM_TYPES;
    const type = PARAM_TYPES[name];
    const bytes = type === 'u32' ? 4 : 8;
    if (
      !Object.hasOwn(PARAM_TYPES, name) ||
      Object.hasOwn(offsets, name) ||
      member.type !== type ||
      member.size !== bytes ||
      member.alignment !== bytes ||
      !Number.isSafeInteger(member.offset) ||
      member.offset < end ||
      member.offset % bytes !== 0 ||
      member.offset + bytes > span
    )
      return undefined;
    offsets[name] = member.offset;
    end = member.offset + bytes;
  }
  return { byteSize: span, ...offsets };
}

type ResampleStage = 'compute' | 'fragment';

const UNIFORM = {
  kind: 'buffer',
  address: 'uniform',
  access: 'read-only',
  type: 'buffer',
  descriptor: { type: 'uniform', hasDynamicOffset: false, minBindingSize: 0 },
} as const;
const SAMPLED = {
  kind: 'texture',
  address: 'handle',
  access: 'read-only',
  type: 'texture',
  descriptor: { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: false },
} as const;
const STORAGE = {
  kind: 'storage-buffer',
  address: 'storage',
  access: 'read-write',
  type: 'buffer',
  descriptor: { type: 'storage', hasDynamicOffset: false, minBindingSize: 0 },
} as const;
const BINDINGS = {
  compute: [UNIFORM, SAMPLED, STORAGE, STORAGE],
  fragment: [UNIFORM, SAMPLED, SAMPLED],
} as const;
type ResampleBinding = (typeof BINDINGS)[ResampleStage][number];

type PublicationValidation<T> = Result<T, string>;

function validateResampleArtifactIdentity(
  entry: ManifestEntry,
  stage: ResampleStage,
): string | undefined {
  if (!/^[a-f0-9]{8}$/.test(entry.hash)) return 'compiler artifact hash is missing or malformed';
  if (!/^[a-f0-9]{64}$/.test(entry.sourceDigest ?? ''))
    return 'source digest is missing or malformed';
  if (!isShaderCompilerProfile(entry.compilerProfile))
    return 'compiler identity is missing or malformed';
  const expectedIdentifier =
    stage === 'compute'
      ? LIGHT_TEXTURE_RESAMPLE_COMPUTE_IDENTIFIER
      : LIGHT_TEXTURE_RESAMPLE_FRAGMENT_IDENTIFIER;
  if (entry.identifier !== expectedIdentifier)
    return 'stable entry identity is missing or incompatible';
  if (
    !isRecord(entry.defines) ||
    !Object.values(entry.defines).every((value) => typeof value === 'boolean')
  )
    return 'the selected boolean compiler defines are missing or malformed';
  return undefined;
}

const PROJECT_ENTRY = {
  compute: 'light_texture_resample',
  fragment: 'light_texture_resample_fragment',
} as const;
const REDUCE_ENTRY = 'light_texture_reduce';
const FULLSCREEN_ENTRY = 'light_texture_fullscreen';

function validateResampleEntryTables(
  entry: ManifestEntry,
  reflection: NonNullable<ManifestEntry['reflection']>,
  stage: ResampleStage,
): string | undefined {
  if (typeof entry.wgsl !== 'string' || entry.wgsl.length === 0) return 'published WGSL is empty';
  const { entryPoints } = reflection;
  if (entryPoints === undefined || entry.entryPoints === undefined)
    return 'both published entry-point tables are required';
  if (JSON.stringify(entryPoints) !== JSON.stringify(entry.entryPoints))
    return 'source entry points and Naga entry points disagree';
  const secondary = stage === 'compute' ? REDUCE_ENTRY : FULLSCREEN_ENTRY;
  const secondaryStage = stage === 'compute' ? 'compute' : 'vertex';
  if (
    entryPoints.length !== 2 ||
    !entryPoints.some((point) => point.name === PROJECT_ENTRY[stage] && point.stage === stage) ||
    !entryPoints.some((point) => point.name === secondary && point.stage === secondaryStage)
  )
    return 'entry names or stages do not match the selected program contract';
  return undefined;
}

function validateResampleNumericalContract(contract: ShaderProgramContract): string | undefined {
  const { numerical } = contract;
  return contract.publicationFormat !== PACKED_FORMAT ||
    numerical?.intermediatePrecision !== 'f32' ||
    numerical?.outputRange?.[0] !== 0 ||
    numerical?.outputRange?.[1] !== 1 ||
    numerical?.reduction !== 'box2x2-mean' ||
    numerical?.mipLevelCount !== COOKIE_MIP_LEVEL_COUNT ||
    numerical?.quantization !== 'unorm8'
    ? 'f32, normalized output, reduction, mip, or publication-format contract is incompatible'
    : undefined;
}

function validateResampleColorTargets(
  contract: ShaderProgramContract,
  stage: ResampleStage,
): string | undefined {
  const { colorTargets } = contract;
  if (stage === 'compute' && (colorTargets === undefined || colorTargets.length !== 0))
    return 'compute program must not declare color targets';
  if (
    stage === 'fragment' &&
    (colorTargets?.length !== 2 ||
      colorTargets[0]?.location !== 0 ||
      colorTargets[0]?.format !== FLOAT_FORMAT ||
      colorTargets[0]?.numericType !== 'float' ||
      colorTargets[1]?.location !== 1 ||
      colorTargets[1]?.format !== contract.publicationFormat ||
      colorTargets[1]?.numericType !== 'float')
  )
    return 'fragment target formats or locations are incompatible';
  return undefined;
}

function resampleResourceFactsAgree(
  global: ShaderReflectionBoundGlobal,
  expected: ResampleBinding,
): boolean {
  if (global.resourceAccess !== expected.access) return false;
  if (expected.type === 'buffer')
    return (
      global.textureClass === undefined &&
      global.sampleType === undefined &&
      global.viewDimension === undefined &&
      global.multisampled === undefined &&
      global.storageFormat === undefined &&
      global.samplerType === undefined
    );
  return (
    global.textureClass === 'sampled' &&
    global.sampleType === expected.descriptor.sampleType &&
    global.viewDimension === expected.descriptor.viewDimension &&
    global.multisampled === expected.descriptor.multisampled &&
    global.storageFormat === undefined &&
    global.samplerType === undefined
  );
}

function validateNagaResampleGlobals(
  reflection: NonNullable<ManifestEntry['reflection']>,
  stage: ResampleStage,
): PublicationValidation<readonly ShaderReflectionBoundGlobal[]> {
  const expectedGlobals = BINDINGS[stage];
  const visibility = stage === 'compute' ? GPU_SHADER_STAGE_COMPUTE : GPU_SHADER_STAGE_FRAGMENT;
  const globals = [...reflection.boundGlobals].sort((left, right) => left.binding - right.binding);
  if (globals.length !== expectedGlobals.length)
    return err('bound resource count does not match the kernel');
  for (let index = 0; index < expectedGlobals.length; index += 1) {
    const expected = expectedGlobals[index];
    const global = globals[index];
    if (
      expected === undefined ||
      global === undefined ||
      global.group !== 0 ||
      global.binding !== index ||
      global.resourceKind !== expected.kind ||
      global.addressSpace !== expected.address ||
      global.visibility !== visibility
    )
      return err(`Naga resource metadata is incompatible at binding ${index}`);
    if (!resampleResourceFactsAgree(global, expected))
      return err(`Naga resource access or image class is incompatible at binding ${index}`);
  }
  return ok(globals);
}

function parseResampleBindingLayout(
  bindings: string,
): PublicationValidation<Record<string, unknown>> {
  let rawLayouts: unknown;
  try {
    rawLayouts = JSON.parse(bindings) as unknown;
  } catch {
    return err('published binding descriptors are not valid JSON');
  }
  if (!Array.isArray(rawLayouts) || rawLayouts.length !== 1)
    return err('exactly one BGL is required');
  const rawLayout = rawLayouts[0];
  if (!isRecord(rawLayout) || rawLayout.label !== '@group(0)' || !Array.isArray(rawLayout.entries))
    return err('published group 0 descriptor is malformed');
  return ok(rawLayout);
}

function sameRecordValues(actual: unknown, expected: Readonly<Record<string, unknown>>): boolean {
  if (!isRecord(actual)) return false;
  let count = 0;
  for (const key in expected) {
    if (actual[key] !== expected[key]) return false;
    count += 1;
  }
  return Object.keys(actual).length === count;
}

function validateResampleBindingRows(
  rows: readonly unknown[],
  globals: readonly ShaderReflectionBoundGlobal[],
  stage: ResampleStage,
): string | undefined {
  if (rows.length !== globals.length) return 'BGL entry count does not match Naga bound globals';
  for (const [index, rule] of BINDINGS[stage].entries()) {
    const row = rows[index];
    if (!isRecord(row) || row.binding !== index || row.visibility !== globals[index]?.visibility)
      return `BGL entry does not match Naga at index ${index}`;
    if (Object.keys(row).length !== 3 || !sameRecordValues(row[rule.type], rule.descriptor))
      return `${rule.type === 'buffer' ? 'buffer access' : 'sampled texture'} descriptor is incompatible at binding ${index}`;
  }
  return undefined;
}

function validateResamplePublicationHeader(
  entry: ManifestEntry,
  stage: ResampleStage,
): PublicationValidation<{
  readonly reflection: NonNullable<ManifestEntry['reflection']>;
  readonly contract: ShaderProgramContract;
}> {
  const { reflection } = entry;
  if (reflection === undefined) return err('Naga reflection is missing');
  const identityFailure = validateResampleArtifactIdentity(entry, stage);
  if (identityFailure !== undefined) return err(identityFailure);
  if (!isShaderProgramContract(entry.programContract))
    return err('program output contract is missing or malformed');
  const contract = entry.programContract;
  const reason =
    validateResampleEntryTables(entry, reflection, stage) ??
    validateResampleNumericalContract(contract) ??
    validateResampleColorTargets(contract, stage);
  return reason !== undefined ? err(reason) : ok({ reflection, contract });
}

const invalidResample = (expected: string, hint: string) =>
  err(RhiError.invalidDescriptor(expected, hint));

function validateResamplePublicationResources(
  entry: ManifestEntry,
  stage: ResampleStage,
  reflection: NonNullable<ManifestEntry['reflection']>,
): PublicationValidation<Pick<PublishedResampleProgramAbi, 'layout' | 'params'>> {
  return tryResult<Pick<PublishedResampleProgramAbi, 'layout' | 'params'>, string>((u) => {
    const naga = u(validateNagaResampleGlobals(reflection, stage));
    const paramsGlobal = naga[0];
    if (paramsGlobal === undefined) u(err('parameter binding 0 is missing'));
    const params = reflectedParams(paramsGlobal as ShaderReflectionBoundGlobal);
    if (params === undefined)
      u(err('parameter member names, types, sizes, or offsets are incompatible'));
    const layout = u(parseResampleBindingLayout(entry.bindings));
    const bindingFailure = validateResampleBindingRows(
      layout.entries as readonly unknown[],
      naga,
      stage,
    );
    if (bindingFailure !== undefined) u(err(bindingFailure));
    if (
      stage === 'compute' &&
      (naga[2]?.elementType !== 'vec4<f32>' ||
        naga[2]?.elementStride !== 16 ||
        naga[2]?.arrayLength !== undefined ||
        naga[3]?.elementType !== 'u32' ||
        naga[3]?.elementStride !== 4 ||
        naga[3]?.arrayLength !== undefined)
    )
      u(err('compute output element type or stride is incompatible'));
    return {
      layout: layout as unknown as PublishedLayoutDescriptor,
      params: params as ResampleParamsAbi,
    };
  });
}

export function validateLightTextureResampleProgramPublication(
  entry: ManifestEntry,
  stage: ResampleStage,
): Result<PublishedResampleProgramAbi, RhiError> {
  const fail = (reason: string) =>
    invalidResample(
      `a source-identified ${stage} resampling publication whose Naga ABI, BGL, and numerical contract agree (${reason})`,
      'rebuild the Engine shader manifest from the owning WGSL entry and its current Naga reflection',
    );
  const header = validateResamplePublicationHeader(entry, stage);
  if (!header.ok) return fail(header.error);
  const resources = validateResamplePublicationResources(entry, stage, header.value.reflection);
  if (!resources.ok) return fail(resources.error);
  return ok({
    ...resources.value,
    colorTargets: header.value.contract.colorTargets ?? [],
    publicationFormat: header.value.contract.publicationFormat as GPUTextureFormat,
  });
}

const PROFILE_FIELDS = [
  'id',
  'language',
  'profileVersion',
  'adapterVersion',
  'compilerVersion',
  'nagaVersion',
] as const;

export function validateLightTextureResampleProgramPair(
  programs: PublishedResamplePrograms,
): Result<
  { readonly compute: PublishedResampleProgramAbi; readonly fragment: PublishedResampleProgramAbi },
  RhiError
> {
  const { compute, fragment } = programs;
  if (compute === undefined || fragment === undefined)
    return invalidResample(
      'both published resampling execution entries to be present',
      'publish the compute and fragment entries from the same Engine shader build',
    );
  return tryResult((u) => {
    const computeAbi = u(validateLightTextureResampleProgramPublication(compute, 'compute'));
    const fragmentAbi = u(validateLightTextureResampleProgramPublication(fragment, 'fragment'));
    if (
      computeAbi.params.byteSize !== fragmentAbi.params.byteSize ||
      PARAM_NAMES.some((name) => computeAbi.params[name] !== fragmentAbi.params[name]) ||
      JSON.stringify(compute.programContract?.numerical) !==
        JSON.stringify(fragment.programContract?.numerical) ||
      computeAbi.publicationFormat !== fragmentAbi.publicationFormat ||
      !sameRecordValues(compute.defines, fragment.defines as Readonly<Record<string, boolean>>) ||
      PROFILE_FIELDS.some(
        (key) => compute.compilerProfile?.[key] !== fragment.compilerProfile?.[key],
      )
    )
      u(
        invalidResample(
          'compute and fragment entries to share the same reflected params, numerical contract, defines, and compiler profile',
          'rebuild both resampling entries together from the same kernel publication',
        ),
      );
    return { compute: computeAbi, fragment: fragmentAbi };
  });
}

function resampleState(
  device: RhiDevice,
  factory: PipelineBuilderShaderModuleFactory,
  program: ManifestEntry,
  abi: PublishedResampleProgramAbi,
  execution: ResampleStage,
): Result<ResampleState, RhiError> {
  const entries = RESAMPLE_STATES.get(device);
  const cached = entries?.get(program);
  if (cached?.execution === execution && cached.wgsl === program.wgsl) return ok(cached);
  return tryResult(() => {
    const label = PROJECT_ENTRY[execution];
    const module = factory.createShaderModule({ code: program.wgsl, label }).unwrap();
    const layout = device.createBindGroupLayout(abi.layout).unwrap();
    const pipelineLayout = device
      .createPipelineLayout({ label: `${label}.layout`, bindGroupLayouts: [layout] })
      .unwrap();
    const compute = (entryPoint: string) =>
      device
        .createComputePipeline({
          label: entryPoint,
          layout: pipelineLayout,
          compute: { module, entryPoint },
        })
        .unwrap();
    const state: ResampleState =
      execution === 'compute'
        ? {
            execution,
            layout,
            wgsl: program.wgsl,
            resample: compute(label),
            reduce: compute(REDUCE_ENTRY),
          }
        : {
            execution,
            layout,
            wgsl: program.wgsl,
            pipeline: device
              .createRenderPipeline({
                label,
                layout: pipelineLayout,
                primitive: { topology: 'triangle-list' },
                vertex: { module, entryPoint: FULLSCREEN_ENTRY, buffers: [] },
                fragment: {
                  module,
                  entryPoint: label,
                  targets: abi.colorTargets.map((t) => ({ format: t.format as GPUTextureFormat })),
                },
              })
              .unwrap(),
          };
    if (entries) entries.set(program, state);
    else RESAMPLE_STATES.set(device, new WeakMap([[program, state]]));
    return state;
  });
}

/** Single-channel block formats decode to (r, 0, 0, 1); the slice splats them to grey. */
function isSingleChannel(format: GPUTextureFormat): boolean {
  return format.startsWith('bc4-') || format.startsWith('eac-r11');
}

/** Walk the physical copy layout in publication order, returning its total byte span. */
function mipCopyBytes(
  format: GPUTextureFormat,
  visit?: (level: number, size: number, offset: number, bytesPerRow: number) => void,
): number {
  let offset = 0;
  const block = textureFormatBlock(format);
  for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
    const size = mipDimension(COOKIE_SLICE_SIZE, level);
    const { bytesPerRow } = textureReadbackLayout(size, size, block);
    visit?.(level, size, offset, bytesPerRow);
    offset += bytesPerRow * size;
  }
  return offset;
}

const PACKED_COPY_BYTES = mipCopyBytes(PACKED_FORMAT);
const FLOAT_COPY_BYTES = mipCopyBytes(FLOAT_FORMAT);

export interface PreparedLightTextureResample {
  readonly execution: 'compute' | 'fragment';
  readonly graph: CompiledRenderGraph<RenderGraphFrame>;
  execute(encoder: RhiCommandEncoder, nativePassNames?: string[]): Result<void, RhiError>;
  submitted(
    completion: Promise<unknown>,
    reportRetirementFailure?: (error: RhiError) => void,
  ): void;
  discard(reportRetirementFailure?: (error: RhiError) => void): void;
}

export interface ScheduledLightTextureResample {
  readonly slice: number;
  readonly work: PreparedLightTextureResample;
  readonly onSubmitted: () => void;
}

function graphFailure(error: RenderGraphError, operation: string): RhiError {
  const cause =
    error.detail !== undefined && 'cause' in error.detail
      ? `; pass cause ${String(error.detail.cause)}`
      : '';
  return RhiError.invalidDescriptor(
    `the RenderGraph ${operation} for light-texture resampling to succeed (${error.expected})`,
    `${error.hint}${cause}`,
  );
}

function graphValue<T>(result: Result<T, RenderGraphError>, operation: string): T {
  if (!result.ok) throw graphFailure(result.error, operation);
  return result.value;
}

const cubeExtent = (size: number, depthOrArrayLayers = 1) => ({
  width: size,
  height: size,
  depthOrArrayLayers,
});

function prepareResampleGraph(input: {
  readonly device: RhiDevice;
  readonly abi: PublishedResampleProgramAbi;
  readonly source: Texture;
  readonly sourceDescriptor: ImportedTextureDescriptor;
  readonly paramsDescriptor: ImportedBufferDescriptor;
  readonly target: Texture;
  readonly slice: number;
  readonly params: Buffer;
  readonly intermediateReadback: Buffer | undefined;
  readonly paramsStride: number;
  readonly state: ResampleState;
}): CompiledRenderGraph<RenderGraphFrame> {
  const { state, abi } = input;
  const graph = new RenderGraphBuilder<RenderGraphFrame>();
  const g = graphValue;
  const source = g(
    graph.importTexture(
      'light-texture-resample.source',
      input.sourceDescriptor,
      () => input.source,
    ),
    'source import',
  );
  const sourceView = g(
    graph.view(source, { label: 'light-texture-resample.source-view', dimension: '2d' }),
    'source view',
  );
  const target = g(
    graph.importTexture(
      'light-texture-resample.output',
      {
        format: abi.publicationFormat,
        size: cubeExtent(COOKIE_SLICE_SIZE, COOKIE_SLICE_CAPACITY),
        mipLevelCount: COOKIE_MIP_LEVEL_COUNT,
        usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
      },
      () => input.target,
    ),
    'output import',
  );
  // Both backends publish every mip of exactly one array layer.
  const targetSlice = g(
    graph.view(target, {
      label: 'light-texture-resample.output-slice',
      dimension: '2d',
      mipLevelCount: COOKIE_MIP_LEVEL_COUNT,
      baseArrayLayer: input.slice,
      arrayLayerCount: 1,
    }),
    'output slice view',
  );
  const params = g(
    graph.importBuffer('light-texture-resample.params', input.paramsDescriptor, () => input.params),
    'parameter import',
  );
  const intermediateReadback =
    input.intermediateReadback === undefined
      ? undefined
      : g(
          graph.importBuffer(
            'light-texture-resample.intermediate-readback',
            {
              size: state.execution === 'compute' ? FLOAT_CHAIN_BYTES : FLOAT_COPY_BYTES,
              usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
            },
            () => input.intermediateReadback as Buffer,
          ),
          'intermediate readback import',
        );

  const paramsBinding = (buffer: Buffer, level: number): BindGroupEntry =>
    bgBuf(0, buffer, input.paramsStride * level, abi.params.byteSize);
  const addFragmentPasses = (
    fragState: Extract<ResampleState, { execution: 'fragment' }>,
  ): void => {
    const readbackViews: GraphTextureView[] | undefined =
      intermediateReadback === undefined ? undefined : [];
    let priorLevel = sourceView;
    const stagedOutput = g(
      graph.createTexture('light-texture-resample.staged-output', {
        format: abi.publicationFormat,
        size: cubeExtent(COOKIE_SLICE_SIZE),
        mipLevelCount: COOKIE_MIP_LEVEL_COUNT,
      }),
      'staged output texture',
    );
    for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
      const texture = g(
        graph.createTexture(`light-texture-resample.f32-${level}`, {
          format: FLOAT_FORMAT,
          size: cubeExtent(COOKIE_SLICE_SIZE >> level),
        }),
        `f32 mip ${level} texture`,
      );
      const output = g(
        graph.view(texture, { label: `light-texture-resample.f32-view-${level}` }),
        `f32 mip ${level} view`,
      );
      const staged = g(
        graph.view(stagedOutput, {
          label: `light-texture-resample.staged-output-${level}`,
          dimension: '2d',
          baseMipLevel: level,
          mipLevelCount: 1,
        }),
        `staged output mip ${level} view`,
      );
      const previous = priorLevel;
      priorLevel = output;
      readbackViews?.push(output);
      g(
        graph.addRasterPass(`light-texture-resample-fragment-${level}`, {
          accesses: [
            { resource: sourceView, usage: 'sampled-read' },
            { resource: previous, usage: 'sampled-read' },
            { resource: params, usage: 'uniform-read' },
            { resource: output, usage: 'color-attachment' },
            { resource: staged, usage: 'color-attachment' },
          ],
          colorAttachments: [output, staged].map((view) => ({
            view,
            loadOp: 'clear' as const,
            storeOp: 'store' as const,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          })),
          encode: ({ pass, resources }) => {
            const bindings = input.device
              .createBindGroup({
                layout: fragState.layout,
                entries: [
                  paramsBinding(resources.buffer(params).unwrap(), level),
                  bgView(1, resources.textureView(sourceView).unwrap()),
                  bgView(2, resources.textureView(previous).unwrap()),
                ],
              })
              .unwrap();
            pass.setPipeline(fragState.pipeline);
            pass.setBindGroup(0, bindings);
            pass.draw(3);
          },
        }),
        `fragment mip ${level} pass declaration`,
      );
    }
    if (readbackViews !== undefined && intermediateReadback !== undefined) {
      g(
        graph.addCopyPass('light-texture-resample-fragment-f32-readback', {
          accesses: [
            ...readbackViews.map((resource) => ({ resource, usage: 'copy-src' as const })),
            { resource: intermediateReadback, usage: 'copy-dst' },
          ],
          encode: ({ encoder, resources }) => {
            const buffer = resources.buffer(intermediateReadback).unwrap();
            mipCopyBytes(FLOAT_FORMAT, (level, size, offset, bytesPerRow) => {
              const view = readbackViews[level];
              if (view === undefined) throw new Error(`missing f32 readback mip ${level}`);
              const src = resources.textureViewSource?.(view).unwrap();
              if (src === undefined) throw new Error('graph resolver omitted texture source facts');
              encoder.copyTextureToBuffer(
                { texture: src.texture },
                { buffer, offset, bytesPerRow, rowsPerImage: size },
                cubeExtent(size),
              );
            });
          },
        }),
        'fragment f32 readback',
      );
    }
    const stagedMips = g(
      graph.view(stagedOutput, { mipLevelCount: COOKIE_MIP_LEVEL_COUNT }),
      'staged mip chain view',
    );
    g(
      graph.addCopyPass('light-texture-resample-publish', {
        accesses: [
          { resource: stagedMips, usage: 'copy-src' },
          { resource: targetSlice, usage: 'copy-dst' },
        ],
        encode: ({ encoder, resources }) => {
          const src = resources.texture(stagedOutput).unwrap();
          const destination = resources.texture(target).unwrap();
          for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++)
            encoder.copyTextureToTexture(
              { texture: src, mipLevel: level },
              { texture: destination, mipLevel: level, origin: { x: 0, y: 0, z: input.slice } },
              cubeExtent(COOKIE_SLICE_SIZE >> level),
            );
        },
      }),
      'fragment publication',
    );
  };
  const addComputePasses = (compState: Extract<ResampleState, { execution: 'compute' }>): void => {
    const levels = g(
      graph.createBuffer('light-texture-resample.f32-levels', { size: FLOAT_CHAIN_BYTES }),
      'f32 level buffer',
    );
    const packed = g(
      graph.createBuffer('light-texture-resample.packed-mips', { size: PACKED_COPY_BYTES }),
      'packed mip buffer',
    );
    // Each dispatch consumes the level written by the preceding dispatch. Neither
    // storage buffer has incoming contents from another graph pass.
    g(
      graph.addComputePass('light-texture-resample-levels', {
        accesses: [
          { resource: sourceView, usage: 'sampled-read' },
          { resource: params, usage: 'uniform-read' },
          { resource: levels, usage: 'storage-write' },
          { resource: packed, usage: 'storage-write' },
        ],
        encode: ({ pass, resources }) => {
          const paramsResource = resources.buffer(params).unwrap();
          const sampled = bgView(1, resources.textureView(sourceView).unwrap());
          const floats = bgBuf(2, resources.buffer(levels).unwrap());
          const quantized = bgBuf(3, resources.buffer(packed).unwrap());
          for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++) {
            const bindings = input.device
              .createBindGroup({
                layout: compState.layout,
                entries: [paramsBinding(paramsResource, level), sampled, floats, quantized],
              })
              .unwrap();
            const groups = Math.ceil((COOKIE_SLICE_SIZE >> level) / WORKGROUP_SIZE);
            pass.setBindGroup(0, bindings);
            pass.setPipeline(level === 0 ? compState.resample : compState.reduce);
            pass.dispatchWorkgroups(groups, groups);
          }
        },
      }),
      'resample and reduce mip chain',
    );
    if (intermediateReadback !== undefined) {
      g(
        graph.addCopyPass('light-texture-resample-compute-f32-readback', {
          accesses: [
            { resource: levels, usage: 'copy-src' },
            { resource: intermediateReadback, usage: 'copy-dst' },
          ],
          encode: ({ encoder, resources }) =>
            encoder.copyBufferToBuffer(
              resources.buffer(levels).unwrap(),
              0,
              resources.buffer(intermediateReadback).unwrap(),
              0,
              FLOAT_CHAIN_BYTES,
            ),
        }),
        'compute f32 readback',
      );
    }
    g(
      graph.addCopyPass('light-texture-resample-publish', {
        accesses: [
          { resource: packed, usage: 'copy-src' },
          { resource: targetSlice, usage: 'copy-dst' },
        ],
        encode: ({ encoder, resources }) => {
          const buffer = resources.buffer(packed).unwrap();
          const texture = resources.texture(target).unwrap();
          mipCopyBytes(PACKED_FORMAT, (mipLevel, size, offset, bytesPerRow) =>
            encoder.copyBufferToTexture(
              { buffer, offset, bytesPerRow, rowsPerImage: size },
              { texture, mipLevel, origin: { x: 0, y: 0, z: input.slice } },
              cubeExtent(size),
            ),
          );
        },
      }),
      'compute publication',
    );
  };
  if (state.execution === 'fragment') addFragmentPasses(state);
  else addComputePasses(state);

  return g(
    graph.compile({
      device: input.device,
      surfaceSize: { width: COOKIE_SLICE_SIZE, height: COOKIE_SLICE_SIZE },
    }),
    'compile',
  );
}

function selectResampleProgram(
  input: LightTextureSliceResampleInput,
): Result<ResampleProgramSelection, RhiError> {
  const renderData = deriveRenderDataTexture(input.asset);
  if (!renderData.ok) return err(sourceDescriptorError(renderData.error));
  const format = renderData.value.format;
  const feature = textureCompressionFeature(format);
  const featureReady = feature === undefined || input.device.features.has(feature);
  const execution = input.execution ?? (input.device.caps.compute ? 'compute' : 'fragment');
  const program = input.programs[execution];
  if (
    (execution === 'compute' && !input.device.caps.compute) ||
    !featureReady ||
    input.factory === undefined ||
    program === undefined
  ) {
    return err(
      RhiError.featureNotEnabled(
        `${execution} resampling${feature === undefined ? '' : ` and '${feature}'`} for a ${format} light texture`,
        execution === 'compute'
          ? 'publish the compute resampling entry, provide its shader module factory, and request the required device features'
          : 'publish the fragment resampling entry, provide its shader module factory, and request the source compression feature',
      ),
    );
  }
  const programPair = validateLightTextureResampleProgramPair(input.programs);
  if (!programPair.ok) return programPair;
  const abi = programPair.value[execution];
  const state = resampleState(input.device, input.factory, program, abi, execution);
  if (!state.ok) return state;
  return ok({ renderData: renderData.value, abi, state: state.value });
}

/**
 * Project a 2D TextureAsset (block-compressed in production, any sampleable
 * format for parity checks) into one light-texture array slice. The returned
 * graph declares every read/write and encodes into the Renderer-owned frame
 * command encoder; its transient resources retire behind that submission.
 */
export function prepareLightTextureSliceResample(
  input: LightTextureSliceResampleInput,
): Result<PreparedLightTextureResample, RhiError> {
  const programSetup = selectResampleProgram(input);
  if (!programSetup.ok) return programSetup;
  const { device, asset } = input;
  const { renderData, abi, state } = programSetup.value;
  const { format } = renderData;
  const alignment = device.limits.minUniformBufferOffsetAlignment;
  if (!Number.isSafeInteger(alignment) || alignment <= 0) {
    return err(
      RhiError.invalidDescriptor(
        'minUniformBufferOffsetAlignment to be published by the selected device',
        'request a device with valid uniform-buffer offset alignment limits',
      ),
    );
  }
  const paramsStride = Math.ceil(abi.params.byteSize / alignment) * alignment;
  let source: Texture | undefined;
  let params: Buffer | undefined;
  const releaseExternal = (): void => {
    if (source !== undefined) device.destroyTexture(source);
    if (params !== undefined) device.destroyBuffer(params);
    source = undefined;
    params = undefined;
  };
  try {
    const { width, height } = asset.shape.extent;
    const sourceDescriptor = {
      label: 'light-texture-resample-source',
      format,
      size: { ...renderData.physicalExtent, depthOrArrayLayers: 1 },
      usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    };
    source = device.createTexture(sourceDescriptor).unwrap();
    // Only level 0 is read: offline block mips use the encoder's filter, not
    // the box mean the CPU projection integrates, so reading them would make
    // the slice depend on how the source was cooked. Level 0 leads the packed
    // layout for block and uncompressed formats alike.
    const level0Asset: TextureAsset = { ...asset, mips: { kind: 'none' } };
    const written = writePackedTextureLevels(device, source, level0Asset, format, asset.data);
    if (!written.ok) {
      releaseExternal();
      return err(
        written.error instanceof RhiError ? written.error : sourceDescriptorError(written.error),
      );
    }
    const {
      byteSize,
      sourceSize,
      grayscale,
      level: levelOffset,
      outputSizeAndRowAlignWords,
    } = abi.params;
    // Only offsets must meet the uniform alignment. The last binding ends after its ABI span.
    const paramsDescriptor = {
      label: 'light-texture-resample-params',
      size: Math.ceil(((COOKIE_MIP_LEVEL_COUNT - 1) * paramsStride + byteSize) / 4) * 4,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    };
    params = device.createBuffer(paramsDescriptor).unwrap();
    const parameterBytes = new Uint8Array(paramsDescriptor.size);
    const parameterView = new DataView(parameterBytes.buffer);
    parameterView.setUint32(sourceSize, width, true);
    parameterView.setUint32(sourceSize + 4, height, true);
    parameterView.setUint32(grayscale, isSingleChannel(format) ? 1 : 0, true);
    parameterView.setUint32(outputSizeAndRowAlignWords, COOKIE_SLICE_SIZE, true);
    parameterView.setUint32(outputSizeAndRowAlignWords + 4, ROW_ALIGN_WORDS, true);
    for (let level = 1; level < COOKIE_MIP_LEVEL_COUNT; level++) {
      const base = paramsStride * level;
      parameterBytes.copyWithin(base, 0, byteSize);
      parameterView.setUint32(base + levelOffset, level, true);
    }
    device.queue.writeBuffer(params, 0, parameterBytes).unwrap();
    const compiled = prepareResampleGraph({
      device,
      abi,
      source,
      sourceDescriptor,
      paramsDescriptor,
      target: input.target,
      slice: input.slice,
      params,
      intermediateReadback: input.intermediateReadback,
      paramsStride,
      state,
    });
    let retired = false;
    let encoded = false;
    const retire = (report?: (error: RhiError) => void): void => {
      if (retired) return;
      retired = true;
      void compiled.retire().then(
        (result) => {
          releaseExternal();
          if (!result.ok) report?.(graphFailure(result.error, 'retire'));
        },
        (cause: unknown) => {
          releaseExternal();
          report?.(
            RhiError.runtimeFailure(
              `light-texture graph retirement to complete (${String(cause)})`,
              'recover the device before preparing a replacement graph',
            ),
          );
        },
      );
    };
    return ok({
      execution: state.execution,
      graph: compiled,
      execute(encoder: RhiCommandEncoder, nativePassNames?: string[]): Result<void, RhiError> {
        if (retired) {
          return err(
            RhiError.runtimeFailure(
              'light-texture graph resources remain live until frame encoding',
              'prepare a new light-texture graph after its generation has retired',
            ),
          );
        }
        if (encoded) return ok(undefined);
        const executed = compiled.execute({ encoder, nativePassNames });
        if (!executed.ok) return err(graphFailure(executed.error, 'execute'));
        encoded = true;
        return ok(undefined);
      },
      submitted: retireAfter,
      discard(report) {
        retireAfter(device.queue.onSubmittedWorkDone(), report);
      },
    });
    function retireAfter(completion: Promise<unknown>, report?: (error: RhiError) => void): void {
      const done = () => retire(report);
      void completion.then(done, done);
    }
  } catch (error) {
    releaseExternal();
    if (error instanceof RhiError) return err(error);
    throw error;
  }
}
