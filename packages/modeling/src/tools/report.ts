import {
  defineCommand,
  type JsonValue,
  operationCommandPath,
  type ToolContribution,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { TS_KERNEL_DIGEST } from '../compute/kernel-digest';
import type {
  CaptureFailure,
  CaptureReport,
  CaptureRequest,
  CaptureResponse,
  SessionSummary,
  SessionValidation,
  ValidationFinding,
} from './protocol';

/** What produced a tool report: the kernel build digest, comparable with the source digest. */
export interface ToolEnvironment {
  readonly kernel: string;
}

export function environmentOf(): ToolEnvironment {
  return { kernel: TS_KERNEL_DIGEST };
}

/** Internal shared strict-object JSON schema builder for modeling tool commands. */
export function objSchema(
  required: readonly string[],
  properties: Record<string, unknown>,
): ToolJsonSchema {
  return {
    type: 'object',
    additionalProperties: false,
    ...(required.length > 0 ? { required: [...required] } : {}),
    properties,
  } as unknown as ToolJsonSchema;
}

/** Internal shared `source`/`values`/`session`/`checkpoint` schema properties. */
export const CAPTURE_SIDE_PROPS = {
  source: {
    type: 'string',
    description: 'Project-relative .pack.ts path whose build() uses model()',
  },
  values: {
    type: 'object',
    description: 'Parameter overrides; defaults come from the Pack declaration',
  },
  session: {
    type: 'integer',
    minimum: 0,
    description:
      'Captured model() session index; default is the only session, else the one whose finish() produced the output',
  },
  checkpoint: {
    type: 'string',
    description: 'Name passed to m.checkpoint(); default is the final mesh',
  },
} as const;

export function toolFail(error: CaptureFailure): never {
  return { ok: false, error: { ...error, detail: (error.detail ?? null) as JsonValue } } as never;
}

export function pickDefined<T extends object>(
  src: Readonly<Record<string, unknown>>,
  keys: readonly (keyof T & string)[],
): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out as Partial<T>;
}

export function defineModelingCommand(
  spec: {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly argsSchema: ToolJsonSchema | object;
    readonly resultSchema?: ToolJsonSchema;
    readonly errors: readonly string[];
  },
  run: (args: Record<string, unknown>) => Promise<unknown> | unknown,
): ToolContribution {
  const argsSchema = spec.argsSchema as ToolJsonSchema;
  return defineCommand(
    {
      id: spec.id,
      path: operationCommandPath(spec.id as never),
      title: spec.title,
      summary: spec.summary,
      realm: 'build',
      argsSchema: toolJsonSchema(argsSchema),
      resultSchema: toolJsonSchema(spec.resultSchema ?? ({ type: 'object' } as ToolJsonSchema)),
      evidence: [],
      capabilities: [],
      errors: [...spec.errors],
      inputSchema: argsSchema as unknown as JsonValue,
    },
    async (raw) => (await run(raw as Record<string, unknown>)) as never,
  ) as ToolContribution;
}

export async function captureSnapshotSide(
  request: (
    args: Record<string, unknown>,
  ) => CaptureRequest | { readonly ok: false; readonly error: CaptureFailure },
  capture: (request: CaptureRequest) => Promise<CaptureResponse>,
  args: Record<string, unknown>,
  expected: string,
): Promise<
  | {
      readonly ok: true;
      readonly report: CaptureReport;
      readonly state: NonNullable<CaptureReport['state']>;
    }
  | { readonly ok: false; readonly error: CaptureFailure }
> {
  const built = request(args);
  if ('ok' in built) return built;
  const response = await capture({ ...built, snapshot: true });
  if (!response.ok) return response;
  const state = response.value.state;
  if (state === undefined) {
    return {
      ok: false,
      error: { code: 'model-capture-failed', expected, hint: 'inspect the capture' },
    };
  }
  return { ok: true, report: response.value, state };
}

/** Version tag of the `model.validate` report. */
export const MODEL_VALIDATE_REPORT = 'forgeax.model.validate/2';

export type ValidateStatus = 'pass' | 'warn' | 'fail';

export interface ModelValidateReport {
  readonly schema: typeof MODEL_VALIDATE_REPORT;
  readonly environment: ToolEnvironment;
  readonly source: string;
  readonly values: Readonly<Record<string, unknown>>;
  /** `fail`: build failed, a session is poisoned or has an error; `warn`: a confirmed warning or a warning diagnostic of an operation (info diagnostics, such as compute-job reports, do not count). */
  readonly status: ValidateStatus;
  readonly build: CaptureReport['build'];
  readonly sessions: readonly {
    readonly index: number;
    readonly output?: string;
    readonly status: ValidateStatus;
    readonly mesh: {
      readonly faces: number;
      readonly edges: number;
      readonly vertices: number;
      readonly boundaryEdges: number;
      readonly closed: boolean;
      readonly volume: number;
    };
    readonly poisoned?: SessionSummary['poisoned'];
    readonly issues: readonly ValidationFinding[];
    readonly issuesTruncated: boolean;
    readonly operations: SessionValidation['operations'];
  }[];
}

function sessionStatus(session: SessionSummary, validation: SessionValidation): ValidateStatus {
  if (session.poisoned !== undefined) return 'fail';
  const issues = validation.issues;
  if (issues.some((i) => i.severity === 'error')) return 'fail';
  if (issues.some((i) => i.severity === 'warn' && i.certainty === 'confirmed')) return 'warn';
  const warned = validation.operations.some((op) =>
    (op.diagnostics as { severity?: string }[]).some((d) => d.severity === 'warn'),
  );
  return warned ? 'warn' : 'pass';
}

const RANK: Readonly<Record<ValidateStatus, number>> = { pass: 0, warn: 1, fail: 2 };

export function validateReport(
  capture: CaptureReport,
  source: string,
  values: Readonly<Record<string, unknown>>,
): ModelValidateReport {
  const sessions = capture.sessions.map((session) => {
    const validation = session.validation;
    if (validation === undefined)
      throw new Error('validateReport needs a capture with validate set');
    return {
      index: session.index,
      ...(session.output === undefined ? {} : { output: session.output }),
      status: sessionStatus(session, validation),
      mesh: {
        faces: session.faces,
        edges: session.edges,
        vertices: session.vertices,
        boundaryEdges: validation.boundaryEdges,
        closed: validation.closed,
        volume: validation.volume,
      },
      ...(session.poisoned === undefined ? {} : { poisoned: session.poisoned }),
      issues: validation.issues,
      issuesTruncated: validation.issuesTruncated,
      operations: validation.operations,
    };
  });
  const worst = sessions.reduce<ValidateStatus>(
    (status, s) => (RANK[s.status] > RANK[status] ? s.status : status),
    'pass',
  );
  return {
    schema: MODEL_VALIDATE_REPORT,
    environment: environmentOf(),
    source,
    values,
    status: capture.build.ok ? worst : 'fail',
    build: capture.build,
    sessions,
  };
}

const site: ToolJsonSchema = {
  type: 'object',
  required: ['path', 'line', 'column'],
  properties: {
    path: { type: 'string', description: 'Project-relative when inside the project' },
    line: { type: 'integer', minimum: 1 },
    column: { type: 'integer', minimum: 1 },
  },
};
const failureSchema: ToolJsonSchema = {
  type: 'object',
  required: ['code', 'expected', 'hint'],
  properties: {
    code: { type: 'string' },
    expected: { type: 'string' },
    hint: { type: 'string' },
    source: site,
  },
};
const status: ToolJsonSchema = { enum: ['pass', 'warn', 'fail'] };

/** JSON schema of {@link ModelValidateReport} in the ToolRuntime schema vocabulary. */
export const MODEL_VALIDATE_REPORT_SCHEMA: ToolJsonSchema = {
  type: 'object',
  required: ['schema', 'source', 'values', 'status', 'build', 'sessions'],
  properties: {
    schema: { const: MODEL_VALIDATE_REPORT },
    environment: {
      type: 'object',
      required: ['kernel'],
      properties: { kernel: { type: 'string' } },
    },
    source: { type: 'string' },
    values: { type: 'object' },
    status,
    build: {
      type: 'object',
      required: ['ok', 'outputs'],
      properties: {
        ok: { type: 'boolean' },
        outputs: { type: 'array', items: { type: 'string' } },
        error: failureSchema,
      },
    },
    sessions: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'status', 'mesh', 'issues', 'issuesTruncated', 'operations'],
        properties: {
          index: { type: 'integer', minimum: 0 },
          output: { type: 'string' },
          status,
          mesh: {
            type: 'object',
            required: ['faces', 'edges', 'vertices', 'boundaryEdges', 'closed', 'volume'],
            properties: {
              faces: { type: 'integer', minimum: 0 },
              edges: { type: 'integer', minimum: 0 },
              vertices: { type: 'integer', minimum: 0 },
              boundaryEdges: { type: 'integer', minimum: 0 },
              closed: { type: 'boolean' },
              volume: { type: 'number' },
            },
          },
          poisoned: failureSchema,
          issues: {
            type: 'array',
            items: {
              type: 'object',
              required: ['code', 'severity', 'certainty', 'location'],
              properties: {
                code: { type: 'string' },
                severity: { enum: ['error', 'warn', 'info'] },
                certainty: { enum: ['confirmed', 'candidate'] },
                location: {
                  type: 'object',
                  properties: {
                    faces: { type: 'array', items: { type: 'integer', minimum: 0 } },
                    vertices: { type: 'array', items: { type: 'integer', minimum: 0 } },
                    point: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                    createdBy: {
                      type: 'object',
                      required: ['label', 'role'],
                      properties: { label: { type: 'string' }, role: { type: 'string' } },
                    },
                    source: site,
                  },
                },
              },
            },
          },
          issuesTruncated: { type: 'boolean' },
          operations: {
            type: 'array',
            items: {
              type: 'object',
              required: ['opIndex', 'op', 'diagnostics'],
              properties: {
                opIndex: { type: 'integer', minimum: 0 },
                op: { type: 'string' },
                label: { type: 'string' },
                source: site,
                diagnostics: { type: 'array' },
              },
            },
          },
        },
      },
    },
  },
};
