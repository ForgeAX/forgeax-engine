import { encodePng } from '@forgeax/engine-image/png';
import {
  type AtlasTile,
  type BatchReadRequest,
  type BufferRecordLayout,
  type BufferRecords,
  bindingReadRequest,
  buildFrameModel,
  createRhiDebugError,
  type DepthProjection,
  type DisplayOptions,
  decodeBufferRecords,
  decodeTape,
  depthImage,
  extractTile,
  type FrameModel,
  type FrameSummary,
  type ImageLayout,
  type ImageStats,
  type InspectField,
  imageStats,
  inspectBufferRecords,
  openReplay,
  type PassSummary,
  passLine,
  type ReadbackSubresource,
  type ReplayBackend,
  type ReplayReadbackResult,
  type ReplaySession,
  type ResourceSummary,
  type RhiDebugError,
  readbackImage,
  summarizeFrame,
  summarizeResources,
  tapeDigest,
  toRgba8,
  type V7Tape,
  type WorkInspection,
  type WorkOutput,
  workOutputs,
} from '@forgeax/engine-rhi-debug';
import type { ToolJsonSchema } from '@forgeax/engine-tool-runtime';
import { ok, type Result } from '@forgeax/engine-types';
import type { CommandError, CommandResult } from '../types.js';
import { completeCommand, failCommand, rejectCommand } from '../types.js';
import {
  RHI_TIMING_OPTION_PROPERTIES,
  type RhiTimingInput,
  type RhiTimingOutput,
} from './timing.js';
import type {
  HostLoadPhase,
  HostLoadSample,
  ReplayAdapterInfo,
  TimestampQuantization,
} from './timing-environment.js';
import { runTimingOperation } from './timing-run.js';

/** `rhi summary --passes`: one row per pass, without the per-work inventory. */
export interface RhiPassesSummary {
  readonly commandCount: number;
  readonly passCount: number;
  readonly resourceCount: number;
  readonly unseededResources: FrameSummary['unseededResources'];
  readonly passes: readonly PassSummary[];
  readonly passLines: readonly string[];
  readonly resources?: readonly ResourceSummary[];
  readonly works?: undefined;
}

export const RHI_TAPE_ARTIFACT_KIND = 'rhi-tape' as const;

export interface ArtifactRef {
  readonly kind: typeof RHI_TAPE_ARTIFACT_KIND;
  readonly digest: string;
  readonly source: string;
  readonly path?: string;
}

export interface CapturedRhiTape extends ArtifactRef {
  readonly bytes: Uint8Array;
}

export interface RhiCaptureFrameValue {
  readonly kind: typeof RHI_TAPE_ARTIFACT_KIND;
  readonly digest: string;
  readonly bytes: Uint8Array;
  readonly source?: string;
  readonly path?: string;
}

export interface RhiCaptureInput {
  readonly signal?: AbortSignal;
}

export interface RhiSummaryInput {
  readonly artifact: ArtifactRef;
  /** Per-pass view (labels, targets, work and pipeline counts) instead of the work list. */
  readonly passes?: boolean;
  /** Regular expression; keeps passes whose pass, pipeline or target label matches. Implies `passes`. */
  readonly label?: string;
}

export interface RhiInspectInput {
  readonly artifact: ArtifactRef;
  readonly workIndex: number;
  readonly fields?: readonly InspectField[];
  readonly buffer?: {
    readonly resourceId: string;
    readonly layout: BufferRecordLayout;
    readonly first: number;
    readonly count: number;
  };
}

/**
 * One read of `rhi.read`: a resource by id, what `workIndex` bound at a
 * binding slot, or a named output that work wrote (`color0`, `depth`,
 * `@group(G)@binding(B)` from `rhi.inspect` outputs). `records` decodes typed
 * struct rows; `image` decodes texels (a buffer names its format and extent),
 * optionally linearizes depth, crops one atlas tile and writes a
 * display-mapped PNG to `image.png`.
 */
export interface RhiReadRequest {
  readonly resourceId?: string;
  readonly binding?: { readonly group: number; readonly binding: number };
  readonly output?: string;
  /** Omit to read the pre-frame (bootstrap) contents. */
  readonly workIndex?: number;
  readonly subresource?: ReadbackSubresource;
  readonly records?: {
    readonly layout: BufferRecordLayout;
    readonly first: number;
    readonly count: number;
  };
  readonly image?: Partial<ImageLayout> &
    DisplayOptions & {
      readonly tile?: AtlasTile;
      readonly png?: string;
      /** Depth texels: grey without fields, view distance with a projection. */
      readonly depth?: true | DepthProjection;
    };
}

export interface RhiReadInput {
  readonly artifact: ArtifactRef;
  readonly reads: readonly RhiReadRequest[];
}

export interface RhiReadValue {
  readonly resourceId: string;
  readonly provenance: ReplayReadbackResult['provenance'];
  readonly byteLength: number;
  readonly digest: string;
  readonly records?: BufferRecords['records'];
  readonly image?: {
    readonly width: number;
    readonly height: number;
    readonly stats: ImageStats;
    readonly png?: string;
  };
}

export interface RhiReadOutput {
  readonly artifact: ArtifactRef;
  /** One result per request, in request order; a failed read never fails the batch. */
  readonly reads: readonly CommandResult<RhiReadValue>[];
}

export const RHI_READ_LIMIT = 64;

export type { RhiTimingInput, RhiTimingOutput } from './timing.js';
export type {
  HostLoadPhase,
  HostLoadSample,
  ReplayAdapterInfo,
  TimedTape,
  TimestampQuantization,
  TimingCheck,
  TimingCheckName,
  TimingEnvironment,
  TimingPreflight,
} from './timing-environment.js';

interface RhiOperationContracts {
  readonly 'rhi.capture': readonly [RhiCaptureInput, ArtifactRef];
  readonly 'rhi.summary': readonly [RhiSummaryInput, RhiSummaryOutput];
  readonly 'rhi.inspect': readonly [RhiInspectInput, RhiInspectOutput];
  readonly 'rhi.read': readonly [RhiReadInput, RhiReadOutput];
  readonly 'rhi.timing': readonly [RhiTimingInput, RhiTimingOutput];
}

export type RhiDebugOperationName = keyof RhiOperationContracts;
export type RhiDebugOperationInput<Name extends RhiDebugOperationName = RhiDebugOperationName> =
  RhiOperationContracts[Name][0];
export type RhiDebugOperationOutput<Name extends RhiDebugOperationName = RhiDebugOperationName> =
  RhiOperationContracts[Name][1];

export interface RhiSummaryOutput {
  readonly artifact: ArtifactRef;
  readonly summary: FrameSummary | RhiPassesSummary;
}

/** One `outputs` entry of `rhi.inspect`: what the work wrote, summarized by digest. */
export interface RhiInspectOutputRead extends Omit<WorkOutput, 'request'> {
  readonly read: CommandResult<RhiReadValue>;
}

export interface RhiInspectOutput {
  readonly artifact: ArtifactRef;
  readonly inspection: Omit<WorkInspection, 'outputs'> & {
    readonly outputs?: readonly RhiInspectOutputRead[];
  };
  readonly bufferRecords?: BufferRecords;
}

/** A replay backend the operation owns; `release` ends the fresh device after replay. */
export interface ReplayBackendLease extends ReplayBackend {
  readonly release: () => void;
  /** The adapter behind `device`, for the `rhi.timing` environment block. */
  readonly adapterInfo?: ReplayAdapterInfo;
  /** Whether the provider rounds timestamps; `rhi.timing` marks the result invalid when `enabled`. */
  readonly timestampQuantization?: TimestampQuantization;
}

export interface OpenedReplayLease {
  readonly session: ReplaySession;
  readonly byteLength: number;
  readonly adapterInfo: ReplayBackendLease['adapterInfo'];
  readonly timestampQuantization: ReplayBackendLease['timestampQuantization'];
  readonly close: () => Promise<void>;
}

/** `rhi.timing` hooks a host may provide: host load samples and the engine build identity. */
export interface RhiTimingHostHooks {
  readonly sampleHostLoad?: (phase: HostLoadPhase) => Promise<HostLoadSample>;
  readonly buildIdentity?: () => Promise<Readonly<
    Record<string, string | number | boolean>
  > | null>;
}

export interface RhiDebugOperationContext extends RhiTimingHostHooks {
  readonly captureFrame: (
    input?: RhiCaptureInput,
  ) => Promise<Result<CapturedRhiTape, RhiDebugError>>;
  readonly readArtifact: (artifact: ArtifactRef) => Promise<CommandResult<Uint8Array>>;
  readonly createReplayBackend?: (tape: V7Tape) => Promise<CommandResult<ReplayBackendLease>>;
  /** Writes `rhi.read` PNG previews; hosts without a filesystem omit it. */
  readonly writeFile?: (path: string, bytes: Uint8Array) => Promise<CommandResult<string>>;
}

export interface RhiDebugOperationHost extends Omit<RhiDebugOperationContext, 'captureFrame'> {
  readonly captureFrame: (
    input?: RhiCaptureInput,
  ) => Promise<Result<RhiCaptureFrameValue, RhiDebugError>>;
}

export function createRhiDebugOperationContext(
  host: RhiDebugOperationHost,
): RhiDebugOperationContext {
  return {
    ...host,
    async captureFrame(input) {
      const captured = await host.captureFrame(input);
      if (!captured.ok) return captured;
      const { digest, source, path, bytes } = captured.value;
      return ok({
        kind: RHI_TAPE_ARTIFACT_KIND,
        digest,
        source: source ?? 'rhi.capture',
        ...(path === undefined ? {} : { path }),
        bytes,
      });
    },
  };
}

export interface RhiDebugOperationDescriptor {
  readonly name: RhiDebugOperationName;
  readonly summary: string;
  readonly inputSchema: ToolJsonSchema;
  readonly outputSchema: ToolJsonSchema;
  readonly recoveryCodes: readonly string[];
}

export interface RhiDebugOperationManifest {
  readonly schemaVersion: '1.0.0';
  readonly artifactRefSchema: ToolJsonSchema;
  readonly operations: readonly RhiDebugOperationDescriptor[];
}

const STR = { type: 'string' } as const;
const NUM = { type: 'number' } as const;
const BOOL = { type: 'boolean' } as const;
const OPEN_OBJ = { type: 'object', additionalProperties: true } as const;
const intProp = (minimum: number, maximum?: number) =>
  ({ type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) }) as const;
const strictObj = <const P extends Readonly<Record<string, ToolJsonSchema>>>(
  properties: P,
  required?: readonly (keyof P & string)[],
) =>
  ({
    type: 'object',
    properties,
    ...(required === undefined ? {} : { required }),
    additionalProperties: false,
  }) as const;

const artifactRefSchema: ToolJsonSchema = strictObj(
  { kind: { type: 'string', enum: [RHI_TAPE_ARTIFACT_KIND] }, digest: STR, source: STR, path: STR },
  ['kind', 'digest', 'source'],
);

function artifactSchema<
  const Fields extends Readonly<Record<string, ToolJsonSchema>>,
  const Required extends readonly (keyof Fields & string)[],
>(fields: Fields, required: Required) {
  return {
    type: 'object',
    properties: { artifact: artifactRefSchema, ...fields },
    required: ['artifact', ...required],
    additionalProperties: false,
  } as const;
}

const recordLayoutSchema: ToolJsonSchema = strictObj(
  {
    stride: intProp(4, 65536),
    fields: {
      type: 'array',
      items: strictObj(
        {
          name: STR,
          offset: intProp(0),
          type: { type: 'string', enum: ['f32', 'u32', 'i32', 'f16'] },
          components: intProp(1, 4),
        },
        ['name', 'offset', 'type', 'components'],
      ),
    },
  },
  ['stride', 'fields'],
);

const recordSliceProps = {
  layout: recordLayoutSchema,
  first: intProp(0),
  count: intProp(1, 4096),
} as const;

export const RHI_INSPECT_INPUT_SCHEMA = artifactSchema(
  {
    workIndex: intProp(0),
    buffer: strictObj({ resourceId: STR, ...recordSliceProps }, [
      'resourceId',
      'layout',
      'first',
      'count',
    ]),
    fields: {
      type: 'array',
      items: { type: 'string', enum: ['bindings', 'pipeline', 'pixels', 'outputs'] },
    },
  },
  ['workIndex'],
);

const readImageSchema: ToolJsonSchema = strictObj({
  format: STR,
  width: intProp(1),
  height: intProp(1),
  offset: intProp(0),
  bytesPerRow: intProp(1),
  tile: strictObj(
    {
      tileWidth: intProp(1),
      tileHeight: intProp(1),
      index: intProp(0),
      border: intProp(0),
      columns: intProp(1),
    },
    ['tileWidth', 'tileHeight', 'index'],
  ),
  exposure: NUM,
  range: {
    type: ['array', 'string'],
    items: NUM,
    minItems: 2,
    maxItems: 2,
    description: "[min, max] or 'auto' for the finite RGB range",
  },
  depth: {
    type: ['boolean', 'object'],
    properties: { near: NUM, far: NUM, reverseZ: BOOL, orthographic: BOOL },
    additionalProperties: false,
    description: 'true for raw grey depth, or {near,far,reverseZ?,orthographic?} for view distance',
  },
  tonemap: { type: 'string', enum: ['clamp', 'reinhard'] },
  png: STR,
});

export const RHI_READ_INPUT_SCHEMA = artifactSchema(
  {
    reads: {
      type: 'array',
      minItems: 1,
      maxItems: RHI_READ_LIMIT,
      items: strictObj({
        resourceId: STR,
        binding: strictObj({ group: intProp(0), binding: intProp(0) }, ['group', 'binding']),
        output: STR,
        workIndex: intProp(0),
        subresource: OPEN_OBJ,
        records: strictObj(recordSliceProps, ['layout', 'first', 'count']),
        image: readImageSchema,
      }),
    },
  },
  ['reads'],
);

const tapeRecovery = ['tape-invalid', 'tape-version-unsupported'] as const;
const replayRecovery = [
  ...tapeRecovery,
  'replay-capability-mismatch',
  'replay-event-failed',
  'replay-position-invalid',
  'readback-failed',
] as const;

export const RHI_DEBUG_OPERATION_MANIFEST: RhiDebugOperationManifest = {
  schemaVersion: '1.0.0',
  artifactRefSchema,
  operations: [
    {
      name: 'rhi.capture',
      summary: 'Capture the next frame and return one rhi-tape ArtifactRef.',
      inputSchema: strictObj({}),
      outputSchema: artifactRefSchema,
      recoveryCodes: [
        'capture-unavailable',
        'capture-busy',
        'capture-snapshot-failed',
        'capture-timeout',
      ],
    },
    {
      name: 'rhi.summary',
      summary:
        'List passes (labels, targets, work and pipeline counts), work indices, pipeline entry points, and missing initial contents from one tape. No GPU or replay needed.',
      inputSchema: artifactSchema({ passes: BOOL, label: STR }, []),
      outputSchema: artifactSchema({ summary: OPEN_OBJ }, ['summary']),
      recoveryCodes: tapeRecovery,
    },
    {
      name: 'rhi.inspect',
      summary:
        'Inspect a workIndex: pipeline and bindings with access read from the tape alone; pixels, every color/depth/storage output it wrote and buffer records replay the ArtifactRef first.',
      inputSchema: RHI_INSPECT_INPUT_SCHEMA,
      outputSchema: artifactSchema({ inspection: OPEN_OBJ, bufferRecords: OPEN_OBJ }, [
        'inspection',
      ]),
      recoveryCodes: [...replayRecovery, 'readback-unsupported'],
    },
    {
      name: 'rhi.read',
      summary:
        'Replay one ArtifactRef once and read up to 64 resources, bindings or named work outputs at work indices as bytes, typed records, image stats, linearized depth, atlas tiles and PNGs.',
      inputSchema: RHI_READ_INPUT_SCHEMA,
      outputSchema: artifactSchema({ reads: { type: 'array', items: OPEN_OBJ } }, ['reads']),
      recoveryCodes: [
        ...replayRecovery,
        'readback-unsupported',
        'read-request-invalid',
        'artifact-write-failed',
      ],
    },
    {
      name: 'rhi.timing',
      summary:
        'Replay one ArtifactRef warmup+repeat times with replay-owned timestamps (steady GPU-copy restore, pipelined readback); report per-pass and whole-frame (sum, union, envelope) GPU p50/p95/min with 95% intervals and drift, optionally isolated, with passes/draws skipped for an interleaved cost delta, or against a `compare` baseline tape; preflight checks GPU idle, timestamp-query and quantization and mark the result invalid when they fail.',
      inputSchema: artifactSchema(
        { compare: artifactRefSchema, ...RHI_TIMING_OPTION_PROPERTIES },
        [],
      ),
      outputSchema: artifactSchema(
        {
          valid: BOOL,
          invalidReasons: { type: 'array', items: STR },
          preflight: OPEN_OBJ,
          environment: OPEN_OBJ,
          timing: OPEN_OBJ,
          benchmark: OPEN_OBJ,
          baseline: artifactRefSchema,
          comparison: OPEN_OBJ,
        },
        ['valid', 'invalidReasons', 'preflight', 'environment'],
      ),
      recoveryCodes: [...replayRecovery, 'timing-timeout', 'timing-input-invalid', 'gpu-busy'],
    },
  ],
};

export function discoverRhiDebugOperations(): readonly RhiDebugOperationDescriptor[] {
  return RHI_DEBUG_OPERATION_MANIFEST.operations;
}

export function renderRhiDebugHelp(): string {
  return [
    'forgeax rhi <capture|summary|inspect|read|timing>',
    ...discoverRhiDebugOperations().map((operation) => `  ${operation.name}: ${operation.summary}`),
    'Usage:',
    '  forgeax rhi summary --artifact PATH --passes --json   (one row per pass: label, targets, work and pipeline counts; no replay)',
    '  forgeax rhi summary --artifact PATH --label "planar|reflection" --json   (passes and resources whose label matches)',
    '  forgeax rhi summary --artifact PATH --json   (work list)',
    `  forgeax rhi inspect --artifact PATH --work-index N --fields '["pipeline","bindings","outputs"]' --json`,
    `  forgeax rhi read --artifact PATH --reads '[{"binding":{"group":0,"binding":2},"workIndex":N,"image":{"format":"rgba16float","width":W,"height":H,"tile":{"tileWidth":8,"tileHeight":8,"index":0},"png":"probe.png"}}]' --json`,
    `  forgeax rhi read --artifact PATH --reads '[{"output":"depth","workIndex":N,"image":{"depth":{"near":0.1,"far":100,"reverseZ":true},"range":"auto","png":"shadow.png"}}]' --json`,
    `  forgeax rhi read --artifact PATH --reads '[{"binding":{"group":0,"binding":3},"workIndex":N,"records":{"layout":{"stride":16,"fields":[{"name":"radiance","offset":0,"type":"f32","components":4}]},"first":0,"count":64}}]' --json`,
    '  forgeax rhi timing PATH   (table: frame union p50 with 95% interval, drift, top passes, preflight; --json for the full result)',
    '  forgeax rhi timing PATH --ci-ms 0.1 --max-repeat 200   (extend repeat until the union p50 interval is at most 0.1 ms)',
    '  forgeax rhi timing CANDIDATE --compare BASELINE   (both tapes interleaved in ABBA chunks; candidate minus baseline with a bootstrap verdict)',
    '  forgeax rhi timing PATH --restore reload --pipeline-depth 0   (old per-replay re-upload; clocks drift, compare only within a run)',
    "  forgeax rhi timing --artifact PATH --skip 'shadow' --json   (base and ablated replays interleave; delta is a cost estimate, the ablated image is wrong)",
    "  forgeax rhi timing --artifact PATH --skip-passes '[3]' --skip-works '[120,121]' --isolate --json   (isolate: submit+wait per pass, sum >= real frame)",
    'Records decode rows [first, first+count) of stride bytes inside the selected buffer window (binding range or subresource {offset,size}); a mappable staging buffer returns readback-unsupported, so read the buffer it was copied from.',
    'summary, and inspect with fields pipeline/bindings only, read the tape and need no replay; pixels, outputs, read and timing replay on the optional upstream Dawn Node WebGPU provider.',
    'Replay uses Dawn; a tape that builds acceleration structures needs FORGEAX_WEBGPU_NODE=wgpu-native from a contributor checkout with @forgeax/engine-rhi-wgpu-native built (otherwise replay-backend-unavailable).',
    'Read requests: one of resourceId, binding or output (binding/output need workIndex); records {layout,first,count}; image {format,width,height,offset,bytesPerRow,tile,depth,exposure,range,tonemap,png}.',
    'Optional --digest verifies the file against an expected sha256 digest.',
    'Inspect fields: pipeline, bindings, pixels, outputs. Use summary.works[].workIndex.',
    'Outputs name what a work wrote: colorN, depth, @group(G)@binding(B) (writable storage); pixels fall back to depth or a storage texture.',
    'ArtifactRef schema:',
    JSON.stringify(RHI_DEBUG_OPERATION_MANIFEST.artifactRefSchema),
  ].join('\n');
}

const RHI_ERROR_RECOVERY: Record<string, (d: Record<string, unknown> | undefined) => string> = {
  'tape-version-unsupported': (d) => `found ${d?.foundVersion}, expected ${d?.expectedVersion}`,
  'replay-event-failed': (d) => `event ${d?.eventIndex} ${d?.kind} at ${d?.stage}`,
  'replay-position-invalid': (d) => `requested ${d?.requested}, available ${d?.available}`,
  'readback-unsupported': (d) => String(d?.reason ?? 'readback is unsupported'),
  'tape-invalid': (d) => String(d?.cause ?? 'tape validation failed'),
  'replay-capability-mismatch': (d) => String(d?.cause ?? 'capability mismatch'),
  'readback-failed': (d) => String(d?.cause ?? 'readback failed'),
};

export function recoverRhiDebugError(error: RhiDebugError): string {
  const raw = error.detail as unknown as Record<string, unknown> | undefined;
  const detail = RHI_ERROR_RECOVERY[error.code]?.(raw) ?? String(raw?.cause ?? 'capture failed');
  return `${error.hint}: ${detail}`;
}

function coreError(error: RhiDebugError): CommandError {
  return {
    code: error.code,
    expected: error.expected,
    hint: recoverRhiDebugError(error),
    detail: error.detail === undefined ? {} : Object.fromEntries(Object.entries(error.detail)),
  };
}

function validateArtifactRef(value: unknown): CommandResult<ArtifactRef> {
  if (value === null || typeof value !== 'object')
    return failCommand(
      'artifact-ref-invalid',
      'an ArtifactRef object',
      'Pass the ArtifactRef returned by rhi.capture unchanged.',
    );
  const candidate = value as Record<string, unknown>;
  if (candidate.kind !== RHI_TAPE_ARTIFACT_KIND)
    return failCommand(
      'artifact-kind-invalid',
      `ArtifactRef.kind to equal ${RHI_TAPE_ARTIFACT_KIND}`,
      'Capture a new RHI tape and pass its ArtifactRef unchanged.',
      { kind: candidate.kind ?? null },
    );
  if (typeof candidate.digest !== 'string' || candidate.digest.length === 0)
    return failCommand(
      'artifact-digest-invalid',
      'ArtifactRef.digest to be a non-empty digest',
      'Use the digest returned with the captured tape.',
    );
  if (typeof candidate.source !== 'string' || candidate.source.length === 0)
    return failCommand(
      'artifact-source-invalid',
      'ArtifactRef.source to identify the producing operation',
      'Use the complete ArtifactRef returned by rhi.capture.',
    );
  return completeCommand({
    kind: RHI_TAPE_ARTIFACT_KIND,
    digest: candidate.digest,
    source: candidate.source,
    ...(typeof candidate.path === 'string' ? { path: candidate.path } : {}),
  });
}

function passMatches(pass: PassSummary, pattern: RegExp): boolean {
  const targets =
    pass.depthTarget === null ? pass.colorTargets : [...pass.colorTargets, pass.depthTarget];
  return [
    pass.label,
    ...pass.pipelines.map(({ label }) => label),
    ...targets.map((target) => target.label),
  ].some((label) => label !== null && pattern.test(label));
}

function projectSummary(
  model: FrameModel,
  options: { readonly passes?: boolean; readonly label?: string },
): CommandResult<FrameSummary | RhiPassesSummary> {
  const summary = summarizeFrame(model);
  if (options.passes !== true && options.label === undefined) return { ok: true, value: summary };
  let pattern: RegExp | undefined;
  if (options.label !== undefined) {
    try {
      pattern = new RegExp(options.label);
    } catch {
      return failCommand(
        'label-invalid',
        'label to be a valid regular expression',
        'Pass a JavaScript regular expression source such as "planar|reflection".',
        { label: options.label },
      );
    }
  }
  const passes =
    pattern === undefined ? summary.passes : summary.passes.filter((p) => passMatches(p, pattern));
  const { works: _works, passes: _passes, ...counts } = summary;
  return completeCommand({
    ...counts,
    passes,
    passLines: passes.map(passLine),
    ...(pattern === undefined ? {} : { resources: summarizeResources(model, pattern) }),
  });
}

function isStructuralInspect(fields: readonly InspectField[] | undefined): boolean {
  return (fields ?? ['pipeline', 'bindings']).every((f) => f === 'pipeline' || f === 'bindings');
}

function inspectStructure(
  model: FrameModel,
  workIndex: number,
  fields: readonly InspectField[] | undefined,
): CommandResult<WorkInspection> {
  const work = model.works[workIndex];
  if (work === undefined) {
    const error = createRhiDebugError('replay-position-invalid', {
      requested: workIndex,
      available: model.works.length,
    });
    return rejectCommand(coreError(error));
  }
  const wanted = fields ?? ['pipeline', 'bindings'];
  return completeCommand({
    workIndex: work.workIndex,
    eventIndex: work.eventIndex,
    passIndex: work.passIndex,
    attachment: undefined,
    ...(wanted.includes('pipeline') ? { pipeline: work.pipeline } : {}),
    ...(wanted.includes('bindings')
      ? {
          bindings: work.bindings,
          vertexBuffers: work.vertexBuffers,
          indexBuffer: work.indexBuffer,
          shaders: work.pipeline.shaders,
          resourceIds: work.bindings
            .map((binding) => binding.resourceId)
            .filter((resourceId): resourceId is string => resourceId !== null),
        }
      : {}),
  });
}

async function readTape(
  reference: ArtifactRef,
  context: RhiDebugOperationContext,
): Promise<CommandResult<{ artifact: ArtifactRef; tape: V7Tape; byteLength: number }>> {
  const admitted = validateArtifactRef(reference);
  if (!admitted.ok) return admitted;
  const artifact = admitted.value;
  const bytes = await context.readArtifact(artifact);
  if (!bytes.ok) return bytes;
  const actual = tapeDigest(bytes.value);
  if (actual !== artifact.digest)
    return failCommand(
      'artifact-digest-mismatch',
      'the file bytes to match ArtifactRef.digest',
      'Use the original captured file or open this file by path to obtain its current digest.',
      { expected: artifact.digest, actual, path: artifact.path ?? null },
    );
  const decoded = decodeTape(bytes.value);
  return decoded.ok
    ? completeCommand({ artifact, tape: decoded.value, byteLength: bytes.value.byteLength })
    : rejectCommand(coreError(decoded.error));
}

export function runRhiDebugOperation<Name extends RhiDebugOperationName>(
  name: Name,
  input: RhiDebugOperationInput<NoInfer<Name>>,
  context: RhiDebugOperationContext,
): Promise<CommandResult<RhiDebugOperationOutput<Name>>>;
export function runRhiDebugOperation(
  name: RhiDebugOperationName,
  input: RhiDebugOperationInput,
  context: RhiDebugOperationContext,
): Promise<CommandResult<RhiDebugOperationOutput>>;
export async function runRhiDebugOperation(
  name: RhiDebugOperationName,
  input: RhiDebugOperationInput,
  context: RhiDebugOperationContext,
): Promise<CommandResult<RhiDebugOperationOutput>> {
  switch (name) {
    case 'rhi.capture': {
      const capture = await context.captureFrame(input as RhiCaptureInput);
      if (!capture.ok) return { ok: false, error: coreError(capture.error) };
      const artifact = validateArtifactRef(capture.value);
      if (!artifact.ok) return artifact;
      return { ok: true, value: artifact.value };
    }
    case 'rhi.summary': {
      const summaryInput = input as RhiSummaryInput;
      const read = await readTape(summaryInput.artifact, context);
      if (!read.ok) return read;
      const { artifact, tape } = read.value;
      const summary = projectSummary(buildFrameModel(tape), summaryInput);
      if (!summary.ok) return summary;
      return completeCommand({ artifact, summary: summary.value });
    }
    case 'rhi.inspect':
      return runInspect(input as RhiInspectInput, context, name);
    case 'rhi.read':
      return runRead(input as RhiReadInput, context);
    case 'rhi.timing':
      return runTimingOperation(input as RhiTimingInput, context, {
        validateArtifactRef,
        coreError,
        openTapeReplay: (artifact) => openTapeReplay(artifact, context, name),
      });
  }
}

/** `pipeline`/`bindings` come from the recorded frame model: no replay device is needed. */
async function inspectOffline(
  input: RhiInspectInput,
  context: RhiDebugOperationContext,
): Promise<CommandResult<RhiInspectOutput>> {
  const read = await readTape(input.artifact, context);
  if (!read.ok) return read;
  const { artifact, tape } = read.value;
  const inspection = inspectStructure(buildFrameModel(tape), input.workIndex, input.fields);
  if (!inspection.ok) return inspection;
  const { outputs: _outputs, ...structural } = inspection.value;
  return completeCommand({ artifact, inspection: structural });
}

async function runInspect(
  inspectInput: RhiInspectInput,
  context: RhiDebugOperationContext,
  name: RhiDebugOperationName,
): Promise<CommandResult<RhiInspectOutput>> {
  if (!Number.isInteger(inspectInput.workIndex) || inspectInput.workIndex < 0)
    return failCommand(
      'work-index-invalid',
      'workIndex to be a non-negative integer',
      'Choose workIndex from the work inventory returned by rhi.summary.',
      { workIndex: inspectInput.workIndex },
    );
  if (inspectInput.buffer === undefined && isStructuralInspect(inspectInput.fields))
    return inspectOffline(inspectInput, context);
  const opened = await openTapeReplay(inspectInput.artifact, context, name);
  if (!opened.ok) return opened;
  try {
    const inspection = await opened.value.session.inspectWork(
      inspectInput.workIndex,
      inspectInput.fields ?? ['pipeline', 'bindings'],
    );
    if (!inspection.ok) return { ok: false, error: coreError(inspection.error) };
    const buffer = inspectInput.buffer;
    const records =
      buffer === undefined
        ? undefined
        : await inspectBufferRecords(
            opened.value.session,
            buffer.resourceId,
            inspectInput.workIndex,
            buffer.layout,
            { first: buffer.first, count: buffer.count },
          );
    if (records !== undefined && !records.ok) return { ok: false, error: coreError(records.error) };
    const { outputs, ...rest } = inspection.value;
    const projected =
      outputs === undefined
        ? rest
        : {
            ...rest,
            outputs: await Promise.all(
              outputs.map(
                async ({ result, ...output }): Promise<RhiInspectOutputRead> => ({
                  ...output,
                  read: result.ok
                    ? await projectRead(result.value, {}, context)
                    : { ok: false, error: coreError(result.error) },
                }),
              ),
            ),
          };
    return completeCommand({
      artifact: opened.value.artifact,
      inspection: projected,
      ...(records?.ok === true ? { bufferRecords: records.value } : {}),
    });
  } finally {
    await opened.value.close();
  }
}

async function openTapeReplay(
  artifact: ArtifactRef,
  context: RhiDebugOperationContext,
  operation: RhiDebugOperationName,
): Promise<
  CommandResult<OpenedReplayLease & { readonly artifact: ArtifactRef; readonly tape: V7Tape }>
> {
  const read = await readTape(artifact, context);
  if (!read.ok) return read;
  const { tape } = read.value;
  if (context.createReplayBackend === undefined)
    return failCommand(
      'replay-backend-unavailable',
      'a fresh ReplayBackend factory',
      `Provide a fresh device and shader factory before running ${operation}.`,
    );
  const backend = await context.createReplayBackend(tape);
  if (!backend.ok) return backend;
  const lease = backend.value;
  let session: ReplaySession | undefined;
  let handedOff = false;
  async function close() {
    try {
      await session?.dispose();
    } finally {
      lease.release();
    }
  }
  try {
    const opened = await openReplay(tape, lease);
    if (!opened.ok) return rejectCommand(coreError(opened.error));
    session = opened.value;
    const timing = operation === 'rhi.timing' ? lease : undefined;
    const value = {
      ...read.value,
      session,
      close,
      adapterInfo: timing?.adapterInfo,
      timestampQuantization: timing?.timestampQuantization,
    };
    handedOff = true;
    return completeCommand(value);
  } finally {
    if (!handedOff) await close();
  }
}

async function runRead(
  input: RhiReadInput,
  context: RhiDebugOperationContext,
): Promise<CommandResult<RhiReadOutput>> {
  if (!Array.isArray(input.reads) || input.reads.length < 1 || input.reads.length > RHI_READ_LIMIT)
    return failCommand(
      'read-request-invalid',
      `reads to hold 1..${RHI_READ_LIMIT} requests`,
      'Split large read sets into several rhi.read calls.',
      { count: Array.isArray(input.reads) ? input.reads.length : null },
    );
  const opened = await openTapeReplay(input.artifact, context, 'rhi.read');
  if (!opened.ok) return opened;
  const { artifact, tape, session, close } = opened.value;
  try {
    const needsBindings = input.reads.some(
      (read) => read.binding !== undefined || read.output !== undefined,
    );
    const works = needsBindings ? buildFrameModel(tape).works : [];
    const reads: CommandResult<RhiReadValue>[] = new Array(input.reads.length);
    const batch: BatchReadRequest[] = [];
    const slots: number[] = [];
    input.reads.forEach((read, slot) => {
      const request = readRequest(read, works);
      if (!request.ok) reads[slot] = request;
      else {
        batch.push(request.value);
        slots.push(slot);
      }
    });
    if (batch.length > 0) {
      const results = await session.readAtWorks(batch);
      if (!results.ok) return { ok: false, error: coreError(results.error) };
      for (const [index, slot] of slots.entries()) {
        const read = results.value[index];
        const request = input.reads[slot] as RhiReadRequest;
        reads[slot] =
          read === undefined || !read.ok
            ? {
                ok: false,
                error: read === undefined ? readInvalid('missing result') : coreError(read.error),
              }
            : await projectRead(read.value, request, context);
      }
    }
    return completeCommand({ artifact, reads });
  } finally {
    await close();
  }
}

function readRequest(
  read: RhiReadRequest,
  works: ReturnType<typeof buildFrameModel>['works'],
): CommandResult<BatchReadRequest> {
  if ([read.resourceId, read.binding, read.output].filter((v) => v !== undefined).length !== 1)
    return { ok: false, error: readInvalid('name exactly one of resourceId, binding or output') };
  if (read.output !== undefined || read.binding !== undefined) {
    const work = read.workIndex === undefined ? undefined : works[read.workIndex];
    if (work === undefined)
      return {
        ok: false,
        error: readInvalid(
          `a${read.output !== undefined ? 'n output' : ' binding'} read needs a workIndex from rhi.summary.works`,
        ),
      };
    if (read.output !== undefined) {
      const outputs = workOutputs(work);
      const output = outputs.find((candidate) => candidate.name === read.output);
      if (output === undefined)
        return rejectCommand(
          readInvalid(
            `work ${work.workIndex} has no output ${read.output}; it wrote ${
              outputs.map((candidate) => candidate.name).join(', ') || 'nothing'
            }`,
          ),
        );
      return recordWindow(read, output.request);
    }
    if (read.binding !== undefined) {
      const request = bindingReadRequest(work, read.binding.group, read.binding.binding);
      return request.ok
        ? recordWindow(read, request.value)
        : { ok: false, error: coreError(request.error) };
    }
  }
  return recordWindow(read, {
    resourceId: read.resourceId ?? '',
    ...(read.workIndex === undefined ? {} : { workIndex: read.workIndex }),
  });
}

/**
 * The byte window a read selects: an explicit `subresource` replaces the bound
 * window, and `records` then narrow it to `stride * [first, first + count)`
 * relative to that window, so a binding read decodes any row range of a large
 * buffer without restating the binding's offset.
 */
function recordWindow(
  read: RhiReadRequest,
  selected: BatchReadRequest,
): CommandResult<BatchReadRequest> {
  const request =
    read.subresource === undefined ? selected : { ...selected, subresource: read.subresource };
  if (read.records === undefined) return { ok: true, value: request };
  const selectedWindow = request.subresource;
  if (selectedWindow !== undefined && !('offset' in selectedWindow))
    return {
      ok: false,
      error: readInvalid('records decode buffer bytes; a texture subresource has no record rows'),
    };
  const window = selectedWindow;
  const base = window?.offset ?? 0;
  const { first, count } = read.records;
  const stride = read.records.layout.stride;
  const offset = base + stride * first;
  const size = stride * count;
  if (window?.size !== undefined && stride * (first + count) > window.size)
    return rejectCommand(
      readInvalid(
        `records ${first}..${first + count - 1} (stride ${stride}) exceed the ${window.size}-byte window at offset ${base}`,
      ),
    );
  return { ok: true, value: { ...request, subresource: { offset, size } } };
}

async function projectRead(
  read: ReplayReadbackResult,
  request: RhiReadRequest,
  context: RhiDebugOperationContext,
): Promise<CommandResult<RhiReadValue>> {
  let records: BufferRecords['records'] | undefined;
  if (request.records !== undefined) {
    const decoded = decodeBufferRecords(read, request.records.layout, request.records);
    if (!decoded.ok) return { ok: false, error: coreError(decoded.error) };
    records = decoded.value.records;
  }
  let image: RhiReadValue['image'];
  if (request.image !== undefined) {
    const { tile, png, exposure, range, tonemap, depth, ...layout } = request.image;
    if (typeof range === 'string' && range !== 'auto')
      return {
        ok: false,
        error: readInvalid(`image.range ${range} is neither [min, max] nor 'auto'`),
      };
    const decoded = readbackImage(read, layout);
    if (!decoded.ok) return { ok: false, error: coreError(decoded.error) };
    const texels =
      depth === undefined
        ? decoded.value
        : depthImage(decoded.value, depth === true ? undefined : depth);
    const cropped = tile === undefined ? ok(texels) : extractTile(texels, tile);
    if (!cropped.ok) return { ok: false, error: coreError(cropped.error) };
    const { width, height } = cropped.value;
    let written: string | undefined;
    if (png !== undefined) {
      if (context.writeFile === undefined)
        return failCommand(
          'artifact-write-failed',
          'a host that can write PNG previews',
          'Run rhi.read through the forgeax CLI, or omit image.png.',
        );
      const display: DisplayOptions = {
        ...(exposure === undefined ? {} : { exposure }),
        ...(range === undefined ? {} : { range }),
        ...(tonemap === undefined ? {} : { tonemap }),
      };
      const saved = await context.writeFile(
        png,
        encodePng(width, height, toRgba8(cropped.value, display)),
      );
      if (!saved.ok) return saved;
      written = saved.value;
    }
    image = {
      width,
      height,
      stats: imageStats(cropped.value),
      ...(written === undefined ? {} : { png: written }),
    };
  }
  return completeCommand({
    resourceId: read.resourceId,
    provenance: read.provenance,
    byteLength: read.bytes.byteLength,
    digest: tapeDigest(read.bytes),
    ...(records === undefined ? {} : { records }),
    ...(image === undefined ? {} : { image }),
  });
}

function readInvalid(cause: string): CommandError {
  return {
    code: 'read-request-invalid',
    expected: 'a read naming a resourceId, or a binding or output together with its workIndex',
    hint: cause,
    detail: {},
  };
}
