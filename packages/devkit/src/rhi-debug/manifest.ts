import type { ToolJsonSchema } from '@forgeax/engine-tool-runtime';

export const RHI_TAPE_ARTIFACT_KIND = 'rhi-tape' as const;
export const RHI_READ_LIMIT = 64;

export type RhiDebugOperationName =
  | 'rhi.capture'
  | 'rhi.summary'
  | 'rhi.inspect'
  | 'rhi.read'
  | 'rhi.timing'
  | 'rhi.diff';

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

export const RHI_DIFF_OPTION_PROPERTIES = {
  label: { type: 'string' },
  maeThreshold: { type: 'number', minimum: 0 },
  maxPasses: { type: 'integer', minimum: 1 },
  heatmapDir: { type: 'string' },
} as const;

const indexList = { type: 'array', items: { type: 'integer', minimum: 0 } } as const;

/** Timing knobs shared by the manifest and the CLI flag schema; `compare` is added per surface. */
export const RHI_TIMING_OPTION_PROPERTIES = {
  repeat: { type: 'integer', minimum: 1 },
  warmup: { type: 'integer', minimum: 0 },
  isolate: { type: 'boolean' },
  skip: { type: 'string' },
  skipPasses: indexList,
  skipWorks: indexList,
  restore: { type: 'string', enum: ['steady', 'reload'] },
  pipelineDepth: { type: 'integer', minimum: 0 },
  ciMs: { type: 'number', exclusiveMinimum: 0 },
  maxRepeat: { type: 'integer', minimum: 1 },
  timeoutMs: { type: 'integer', minimum: 1 },
  maxGpuPercent: { type: 'number', exclusiveMinimum: 0 },
  requireIdle: { type: 'boolean' },
} as const;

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

const tapeRecovery = ['tape-invalid'] as const;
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
    {
      name: 'rhi.diff',
      summary:
        'Replay a candidate ArtifactRef and a `compare` baseline tape, align passes by label and occurrence, and report per-pass pixel MAE, percentiles, luminance ratio, non-finite counts, and optional diff heatmaps to localize the first diverging pass.',
      inputSchema: artifactSchema({ compare: artifactRefSchema, ...RHI_DIFF_OPTION_PROPERTIES }, [
        'compare',
      ]),
      outputSchema: artifactSchema(
        {
          baseline: artifactRefSchema,
          summary: OPEN_OBJ,
          passes: { type: 'array', items: OPEN_OBJ },
          table: STR,
        },
        ['baseline', 'summary', 'passes', 'table'],
      ),
      recoveryCodes: [
        ...replayRecovery,
        'label-invalid',
        'diff-input-invalid',
        'artifact-write-failed',
      ],
    },
  ],
};

export function discoverRhiDebugOperations(): readonly RhiDebugOperationDescriptor[] {
  return RHI_DEBUG_OPERATION_MANIFEST.operations;
}
